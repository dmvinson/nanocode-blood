import { clock } from './clock.mjs'
import { context, legacyInbox, simulation } from './simulation.mjs'

export function check(ok, invariant) {
  if (!ok) throw Object.assign(new Error(invariant), { code: 'INVARIANT' })
}

export function legacyHost(upstream, fault, trace, overrides, saved = { inbox: legacyInbox(), runs: new Map() }) {
  return host(upstream, fault, trace, overrides, saved)
}

export function host(upstream, fault, trace, overrides = {}, saved) {
  let serial = saved?.serial ?? 0, violation, pushes = 0, stopped = false
  const { now, advance, timeout } = clock(saved?.time ?? 1800000000000)
  const uuid = () => `00000000-0000-4000-8000-${(++serial).toString(16).padStart(12, '0')}`
  const deny = name => { violation = name; check(false, name) }
  const pending = []
  function actor(snapshot) {
    const ctx = context(snapshot)
    ctx.waitUntil = task => pending.push(Promise.resolve(task).catch(() => { violation = 'background rejection' }))
    return ctx
  }
  async function drain() {
    for (let i = 0; pending.length; i++) {
      check(i < 64, 'background work did not settle')
      await Promise.all(pending.splice(0))
    }
    check(!violation, violation)
  }
  const inbox = actor(saved?.inbox), vault = actor(saved?.vault), runs = new Map(), sockets = new Set()
  vault.blockConcurrencyWhile = fn => {
    const task = fn()
    vault.waitUntil(task)
    return task
  }
  vault.storage.get = async key => vault.storage.kv.get(key)
  inbox.getWebSockets = () => [...sockets]
  inbox.acceptWebSocket = socket => sockets.add(socket)
  let workspace, credentials
  const env = {
    LOCAL_TOKEN: 'simulation-only', APNS_PRIVATE_KEY: 'synthetic', APNS_TOPIC: 'test.relay',
    APNS_TEAM_ID: 'test', APNS_KEY_ID: 'test', CREDENTIALS: { getByName: () => credentials },
    ...upstream.env,
    WORKSPACES: { getByName: () => workspace },
    RUNS: { getByName(id) {
      if (!runs.has(id)) runs.set(id, new Run(actor(), env))
      return runs.get(id)
    } },
  }
  const dropped = new Error('lost RPC')
  const alarms = []
  const evidence = { alarms }
  let { dispatch, publish, progress, deadline } = fault
  function boot() {
    credentials = new RelayCredentials(vault, env)
    workspace = new Workspace(inbox, env)
    for (const [id, run] of runs) runs.set(id, new Run(run.ctx, env))
    const finish = workspace.finish.bind(workspace)
    workspace.finish = async (...args) => {
      if (!publish) return finish(...args)
      publish = false
      if (fault.publish === 'after') await finish(...args)
      evidence.published = inbox.storage.kv.get('run:0')?.status !== 'running'
      throw dropped
    }
    const update = workspace.progress.bind(workspace)
    workspace.progress = (...args) => {
      if (!progress) return update(...args)
      progress = false
      throw dropped
    }
  }
  async function restart() {
    await drain()
    boot()
    await drain()
    trace.push(['evict', now()])
  }
  function snapshot() {
    return {
      serial, time: now(), inbox: inbox.storage.snapshot(), vault: vault.storage.snapshot(),
      runs: new Map([...runs].map(([id, run]) => [id, run.ctx.storage.snapshot()])),
    }
  }
  function crash() {
    check(!stopped, 'world already stopped')
    stopped = true
    sockets.clear()
    trace.push(['crash', now()])
    return host(upstream, fault, trace, overrides, snapshot())
  }
  const getRun = env.RUNS.getByName
  env.RUNS.getByName = id => {
    const run = getRun(id)
    if (!dispatch) return run
    return { cancel: () => run.cancel(), async enqueue(a) {
      dispatch = false
      if (fault.dispatch === 'after') await run.enqueue(a)
      evidence.enqueued = !!run.ctx.storage.kv.get('assignment')
      throw dropped
    } }
  }
  let alarmFailures = 0
  const arm = inbox.storage.setAlarm
  inbox.storage.setAlarm = async at => {
    if (alarmFailures) { alarmFailures--; throw dropped }
    await arm(at)
  }
  let step = 0
  async function tick() {
    check(!stopped, 'stopped world')
    const queue = []
    for (const obj of [workspace, ...runs.values()]) {
      const at = await obj.ctx.storage.getAlarm()
      if (at !== null) queue.push({ obj, at })
    }
    if (!queue.length) return false
    check(++step <= 32, 'alarm queue did not quiesce')
    queue.sort((a, b) => a.at - b.at)
    const start = now()
    const { obj, at } = queue[step === 2 && fault.reorder ? queue.length - 1 : 0]
    advance(Math.max(0, at - now()) + (fault.delayMs ?? 0))
    alarms.push({ rank: queue.findIndex(item => item.obj === obj), count: queue.length, delay: now() - Math.max(start, at) })
    await obj.ctx.storage.deleteAlarm()
    const kind = obj === workspace ? 'workspace' : 'run'
    trace.push([kind, now()])
    try {
      await obj.alarm()
      if (step % 2 === fault.duplicateParity) {
        trace.push(['redelivery', step])
        await obj.alarm()
      }
    } catch (e) {
      if (e !== dropped) throw e
      await restart()
    }
    await drain()
    return true
  }
  async function exchange(path, body, headers = {}) {
    check(!stopped, 'stopped world')
    const response = await worker.fetch(new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${env.LOCAL_TOKEN}`, 'content-type': 'application/json', ...headers },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    }), env)
    await drain()
    return response
  }
  async function request(path, body, status = 200, headers = {}) {
    const response = await exchange(`/api/${path}`, body, headers)
    check(response.status === status, `${path.split('?')[0]} status ${status} expected`)
    if (status === 101) return response.webSocket
    if (status !== 204) return response.json()
  }
  async function fetch(url, options) {
    check(!stopped, 'stopped world')
    const endpoint = new URL(url instanceof Request ? url.url : url)
    if (endpoint.hostname === 'api.push.apple.com') {
      pushes++
      const raw = url instanceof Request ? await url.text() : options.body
      const body = JSON.parse(raw)
      if (body.aps?.alert?.body !== 'A task is complete.' || raw.includes('Trip')) violation = 'private push'
      return new Response(null, { status: fault.expiredPush ? 410 : 200 })
    }
    if (deadline && ['api.openai.com', 'opencode.ai', 'api.anthropic.com'].includes(endpoint.hostname)) {
      deadline = false
      advance(120001)
      if (!options.signal.aborted) violation = 'missing model deadline'
      options.signal.throwIfAborted()
    }
    advance(5)
    const before = upstream.calls.length
    const response = await upstream.fetch(url, options).catch(() => {
      options.signal?.throwIfAborted()
      return deny('unexpected outbound request')
    })
    if (fault.lostWriteReply && upstream.calls[before] === 'tools/call') throw dropped
    if (response.status === 202 && upstream.calls[before] === 'notifications/initialized') {
      const body = new ReadableStream({ cancel() { trace.push(['cancel', before]) } })
      return new Response(body, { status: 202, headers: response.headers })
    }
    return response
  }
  const { worker, Workspace, Run, RelayCredentials } = simulation({
    now, uuid, timeout, fetch, deny,
    signJWT: () => 'synthetic',
    'socket.open'(initial) {
      const frames = []
      let code
      const server = { send: text => frames.push(JSON.parse(text).revision), close(value) { code = value; sockets.delete(server) } }
      inbox.acceptWebSocket(server)
      server.send(initial)
      return { status: 101, webSocket: { frames, async close() {
        await workspace.webSocketClose(server)
        check(code === 1000 && !sockets.has(server), 'socket did not close normally')
      } } }
    },
    ...overrides,
    observe(name, phase, group, symbol) {
      if (phase === 'throw') trace.push(['throw', name])
      overrides.observe?.(name, phase, group, symbol)
    },
  })
  if (saved) for (const [id, snapshot] of saved.runs) runs.set(id, { ctx: actor(snapshot) })
  boot()
  return { request, exchange, restart, crash, snapshot, advance, tick, drain, dropped, inbox, uuid, evidence,
    get workspace() { return workspace },
    get runContexts() { return [...runs.values()].map(run => run.ctx) },
    get pushes() { return pushes }, failAlarms(n) { alarmFailures = n },
    [Symbol.dispose]() { sockets.clear() } }
}
