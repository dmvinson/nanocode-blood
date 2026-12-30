import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { check, legacyHost } from './world-host.mjs'
import { clientStep, load, syncDecision } from '../client/web/view.mjs'
import { submit } from '../client/commands.sim.mjs'
import { syntheticUpstream } from '../provider/upstream.mjs'
import { project } from './schedules.mjs'

const view = await load(await readFile(new URL('../client/dist/view.wasm', import.meta.url)))

export function schedule(seed, faults) {
  return project('world', faults?.every(Number.isInteger) ? { seed, legacy: faults } : { seed, faults })
}

// The three peers own separate snapshots and outboxes. The DOM, SwiftUI and
// device persistence are outside the simulator; sync and rendering are not.
export function peer(name, trace) {
  let state, target = -1, outbox = [], committed = '[]', signedOut = false
  const apple = name !== 'web'
  const drafts = input => clientStep('drafts', { apple, outbox, signedOut, ...input })
  function persist(entries) {
    outbox = entries
    committed = JSON.stringify(drafts({ event: 'save' }).outbox)
  }
  function receive(input) {
    const current = state?.revision ?? -1
    const result = syncDecision({ current, target, signedOut, outbox, ...input })
    if (input.event !== undefined) {
      const hint = clientStep('transport', { event: 'hint', apple, signedOut, plan: result, revision: input.event })
      check(hint.effect === 'hint', 'valid socket hint ignored')
      target = hint.target
    } else if (input.status !== undefined) {
      const { effect } = clientStep('transport', { event: input.status ? 'response' : 'failure',
        apple, signedOut, plan: result, current, status: input.status, body: true,
        command: !!input.command, chat: !!input.chat })
      if (effect === 'signOut') {
        signedOut = true
        state = undefined
      }
      if (effect === 'apply') {
        check(input.state.revision > current, 'client applied stale revision')
        state = input.state
      }
      if (effect === 'apply' || effect === 'accept') {
        persist(drafts({ event: 'settle', confirmed: result.confirmed, missing: result.missing }).outbox)
      }
      trace.push([name, effect])
    }
    trace.push([name, state?.revision ?? -1, target, outbox.length])
    return result
  }
  return {
    receive,
    get state() { return state },
    get pending() { return outbox.length },
    get next() {
      const intent = outbox[0]
      const { send, command } = drafts({ event: 'enqueue', retry: true, intent })
      check(send === intent.clientId, 'retry selects pending receipt')
      return command
    },
    queue(intent) {
      const plan = drafts({ event: 'enqueue', intent })
      const { send } = plan
      check(send === intent.clientId, 'new intent gets its own receipt')
      persist(plan.outbox)
      check(drafts({ event: 'enqueue', intent: { ...intent, clientId: 'duplicate' } }).send === send,
        'repeated action reuses its pending receipt')
    },
    restart() {
      state = undefined
      target = -1
      outbox = drafts({ event: 'restore', outbox: JSON.parse(committed) }).outbox
    },
    screen(page = 'chat', chatGPTConnected = false) { return view({ state, page, thread: 'scout', chatGPTConnected }) },
  }
}

export async function run(seed, faults, observe, createHost = legacyHost) {
  const plan = schedule(seed, faults)
  const { inject: fault, account } = plan
  const upstream = syntheticUpstream(account)
  const trace = [account]
  using world = createHost(upstream, fault, trace, observe ? { observe } : {})
  const { request, restart, inbox } = world
  const evidence = world.evidence
  const phone = peer('phone', trace), desktop = peer('desktop', trace), web = peer('web', trace)
  const peers = [phone, desktop, web]
  const count = call => upstream.calls.filter(item => item === call).length
  let permitted = false, revision = 0
  function inspect() {
    // Inspect durable rows independently of the actor's own projection.
    const kv = inbox.storage.kv
    const { revision: next, messageCount, runCount } = kv.get('state')
    const messages = Array.from({ length: messageCount }, (_, i) => kv.get(`message:${i}`))
    const runs = Array.from({ length: runCount }, (_, i) => kv.get(`run:${i}`))
    check(next >= revision, 'durable revision decreased')
    revision = next
    check(runs.length === 1 && messages[0]?.clientId === 'phone-1', 'one durable prompt and run')
    const [run] = runs
    check(run.messageId === messages[0].id, 'run linked to prompt')
    check(messages.length === (run.status === 'completed' ? 2 : 1), 'one reply only on completion')
    if (messages.length === 2) check(messages[1].replyTo === run.messageId && messages[1].author === 'scout', 'reply attribution')
    check(count('tools/call') <= Number(permitted), 'unapproved or repeated effect')
    trace.push(['state', next, run.status, messages.length, count('tools/call')])
    return run
  }
  async function settle(phase) {
    const delayed = new Map()
    for (const { action, peer } of plan[phase]) {
      const client = peers[peer]
      trace.push([phase, action, peer])
      switch (action) {
        case 'alarm': await world.tick(); break
        case 'evict': await restart(); break
        case 'restart':
          delayed.delete(client)
          client.restart()
          break
        case 'read': delayed.set(client, await request('state')); break
        case 'poll': client.receive({ status: 200, state: await request('state') }); break
        case 'deliver':
          if (delayed.has(client)) {
            const before = client.state
            client.receive({ status: 200, state: delayed.get(client) })
            check(client.state === before, 'older read replaced fresh snapshot')
          }
          break
        case 'resend':
          if (client.pending) {
            const state = await request('command', client.next)
            client.receive({ status: 200, state, chat: true, command: true, clientId: send.clientId })
          }
          break
        default: check(false, 'unknown Blood action')
      }
      inspect()
      if (client.state && (action === 'poll' || action === 'deliver' || action === 'resend')) {
        const rows = client.screen().rows
        for (const [i, message] of client.state.messages.entries()) {
          check(rows[i].key === message.id, 'intermediate transcript order')
        }
        trace.push(['render', peer, rows])
      }
    }
    while (await world.tick()) inspect()
    return inspect()
  }
  await world.drain()
  await request('state', undefined, 401, { authorization: 'wrong' })
  await request('command', {}, 403, { origin: 'https://other.invalid' })
  if (account !== 'chatgpt') {
    await request(`credential/${account}`, { key: upstream.key })
    await request('command', { type: 'bot.update', botId: 'scout', name: 'Scout', instructions: '', model: upstream.model })
  }
  await request('notifications', { installation: world.uuid(), token: 'aa'.repeat(32) }, 204)
  await request('mcp', upstream.server)
  const [connection] = (await request('state')).mcp.connections
  const grant = { type: 'grant', connectionId: connection.id, botId: 'scout', tool: 'post_note', mode: 'ask' }
  await request('mcp', grant)
  const socket = () => request('events', undefined, 101, { upgrade: 'websocket' })
  const frames = await socket()
  for (const client of peers) client.receive({ state: await request('state'), status: 200 })
  const initial = web.state
  const compose = phone.screen().rows.find(row => row.kind === 'compose')
  const { command: send } = submit(phone.state, compose, { text: 'Trip', clientId: 'phone-1' })
  const mode = fault.permission
  let ack, run, waiting, decision, final, decisionWeb, submittingActor
  async function submitMessage() {
    submittingActor = world.workspace
    phone.queue(send)
    if (fault.alarmFailure) world.failAlarms(1)
    try { ack = await request('command', send) } catch (error) {
      if (error !== world.dropped) throw error
    }
    inspect()
  }
  async function acknowledge() {
    evidence.rebooted = submittingActor !== world.workspace
    evidence.ackFailed = !ack
    if (!ack || fault.lostAck) {
      phone.receive({ status: 0, chat: true, command: true, clientId: send.clientId })
      phone.restart()
      check(phone.pending === 1, 'lost unacknowledged send')
      evidence.unacknowledged = !!ack && phone.pending === 1
      if (!ack) await request('command', phone.next) // restore a failed alarm, lose its reply
    } else phone.receive({ status: 200, state: ack, chat: true, command: true, clientId: send.clientId })
    await request('command', { ...send, text: 'different' }, 409)
    run = await settle('send')
  }
  async function retry() {
    check(run.status === 'failed' && !count('tools/call'), 'provider timeout is retryable')
    desktop.receive({ status: 200, state: await request('state') })
    const retry = desktop.screen().rows.find(row => row.action.type === 'run.retry')
    check(retry?.action.runId === run.id, 'retry action targets failed run')
    const { command } = submit(desktop.state, retry, { clientId: 'desktop-1' })
    desktop.queue(command)
    await request('command', command)
    await restart()
    desktop.receive({ state: await request('command', command), status: 200, chat: true, command: true, clientId: command.clientId })
    run = await settle('retry')
  }
  async function review() {
    check(run.status === 'waiting' && count('model') === 1, 'model awaits owner')
    waiting = await request('state')
    desktop.receive({ status: 200, state: waiting })
    const approval = desktop.screen('approvals').rows.find(row => row.action.approve === (mode !== 'reject'))
    decision = submit(desktop.state, approval).command
    check(decision?.requestId === run.requestId && decision?.type === 'decide', 'approval bound to pending request')
  }
  async function failWake() {
    world.failAlarms(3)
    await request('mcp', decision, 503)
    check((await request('state')).mcp.requests[0].status === 'pending', 'failed wake preserves approval')
    evidence.pendingAfterFailure = true
    inspect()
    await restart()
  }
  async function revoke() {
    await request('mcp', { ...grant, mode: 'off' })
    await request('mcp', grant)
  }
  function race() {
    // Interleave the owner's second device while the approved call is still
    // negotiating its HTTP session, before the write leaves Relay.
    const sendHTTP = upstream.fetch
    upstream.fetch = async (...args) => {
      upstream.fetch = sendHTTP
      const response = await sendHTTP(...args)
      check(upstream.calls.at(-1) === 'initialize', 'revoke during MCP handshake')
      await revoke()
      evidence.revokedInFlight = true
      return response
    }
  }
  async function decide() {
    permitted = mode === 'allow'
    await request('mcp', decision, mode === 'revoke' ? 400 : 200)
    inspect()
  }
  async function replay() {
    await restart()
    await request('mcp', decision, 400)
    evidence.replayDenied = true
  }
  const outcome = mode === 'reject' ? 'rejected' : mode !== 'allow' ? 'invalidated' : fault.lostWriteReply ? 'uncertain' : 'completed'
  async function finish() {
    const completed = await settle('approval')
    check(completed.status === 'completed', 'resume reaches completion')
    check(count('model') === 2 && count('tools/call') === Number(permitted), 'model and tool call budget')
    upstream.assertDone()
    check(world.pushes === 1 && inbox.storage.kv.get('apns').length === Number(!fault.expiredPush), 'push registration lifecycle')
    if (phone.pending) phone.receive({ status: 200, state: await request('command', phone.next), chat: true, command: true, clientId: send.clientId })
    final = await request('state')
    check(final.mcp.requests.length === 1 && final.mcp.requests[0].status === outcome, 'durable tool outcome')
    check(final.messages[1].text === (outcome === 'completed' ? 'Posted Trip.' : `post_note: ${outcome}. Check Approvals before retrying.`), 'reply describes actual effect')
    check(frames.frames.at(-1) === final.revision, 'socket advertises final revision')
    await frames.close()
    const cancelled = trace.filter(([kind]) => kind === 'cancel').map(([, index]) => index)
    check(cancelled.length > 0 && cancelled.length === count('notifications/initialized') &&
      new Set(cancelled).size === cancelled.length, 'MCP notification body must be cancelled exactly once')
  }
  async function reconnect() {
    const reconnect = web.receive({ status: 0, connected: false })
    check(reconnect.reconnectMs > 0, 'disconnected socket schedules reconnect')
    world.advance(reconnect.reconnectMs)
    const fresh = await socket()
    evidence.reopened = fresh !== frames && fresh.frames[0] === final.revision
    decisionWeb = web.receive({ event: fresh.frames[0], connected: true })
    await fresh.close()
  }
  function deliver() {
    for (const event of frames.frames.reverse()) decisionWeb = web.receive({ event, connected: true })
  }
  const phases = { submit: submitMessage, restart, acknowledge, retry, review, failWake, revoke, race, decide, replay, finish, reconnect, deliver }
  for (const phase of plan.phases) {
    check(Object.hasOwn(phases, phase), 'unbound world phase')
    await phases[phase]()
  }
  check(decisionWeb.refresh === (web.state?.revision !== final.revision) && decisionWeb.target === final.revision, 'socket drives latest refresh')
  if (fault.staleRead && decisionWeb.refresh) {
    // A GET begun before approval can land after the final socket hint.
    web.receive({ status: 200, state: waiting, connected: true })
    const catchUp = web.receive({ pollOK: true, connected: true })
    check(catchUp.refresh && catchUp.pollMs === 100, 'stale GET schedules immediate catch-up')
    world.advance(catchUp.pollMs)
  }
  evidence.staleReads = 0
  for (const client of peers) {
    if (client !== web) {
      const poll = client.receive({ connected: false, status: 204 })
      check(poll.pollMs > 0, 'offline client schedules poll')
      world.advance(poll.pollMs)
    }
    const since = client.state?.revision
    const status = since === final.revision ? 204 : 200
    const result = client.receive({ status, state: await request(since === undefined ? 'state' : `state?since=${since}`, undefined, status) })
    check(!result.refresh, 'client caught up to advertised revision')
    if (fault.staleRead) {
      client.receive({ status: 200, state: waiting })
      client.receive({ status: 200, state: initial })
      evidence.staleReads++
      evidence.staleRejected = client.state.revision > waiting.revision
    }
    check(!client.pending && isDeepStrictEqual(client.state, final), 'all clients converge without pending sends')
    const rows = client.screen().rows
    check(rows[0].key === final.messages[0].id && rows[1].key === final.messages[1].id, 'transcript order')
  }
  await restart()
  check(isDeepStrictEqual(await request('state'), final), 'workspace survives final restart')
  if (account !== 'chatgpt') check((await request('credential'))[account], 'account survives eviction')
  await request(`state?since=${final.revision}`, undefined, 204)
  const { events } = await request('diagnostics')
  for (const secret of ['Trip', upstream.key, 'fake-notes', 'simulation-only']) {
    check(!JSON.stringify(events).includes(secret), 'private diagnostics')
  }
  const rows = web.screen().rows
  await request('state', undefined, 401, { authorization: 'expired' })
  for (const client of peers) {
    const denied = client.receive({ status: 401 })
    check(!client.state && denied.signOut && !denied.pollMs && !denied.reconnectMs, 'expiry clears transcript and stops sync')
    const late = client.receive({ status: 200, state: final })
    check(!client.state && late.signOut && !late.accepted, 'delayed response cannot revive session')
  }
  const coverage = project('witnesses', {
    ...evidence, faults: [...new Map(plan.faults.map(f => [f.site, f])).values()],
    errors: trace.filter(([k]) => k === 'throw').map(([, name]) => name),
    redelivery: trace.filter(([k]) => k === 'redelivery').map(([, step]) => step % 2),
    events: events.map(e => `${e.stage}:${e.outcome}`), status: final.mcp.requests[0].status,
    expired: !inbox.storage.kv.get('apns').length, connected: decisionWeb.target === final.revision,
    writes: count('tools/call'), replies: final.messages.length - 1,
  })
  for (const name of coverage.eligible) check(coverage.observed.includes(name), `Missing fault witness: ${name}`)
  coverage.actions = plan.faults
  return { trace, calls: upstream.calls, outcome, events, messages: final.messages, rows, coverage }
}
