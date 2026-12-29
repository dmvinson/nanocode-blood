import { exportPKCS8, generateKeyPair } from 'jose'
import { clock } from './clock.mjs'
import { context, RelayCredentials, Run, Workspace, worker } from './simulation.mjs'

// Sign synthetic pushes with an ephemeral key. The signature and key never
// enter a schedule, comparison or request to an actual network.
const signingKey = await exportPKCS8((await generateKeyPair('ES256', { extractable: true })).privateKey)

export function check(ok, invariant) {
  if (!ok) throw Object.assign(new Error(invariant), { code: 'INVARIANT' })
}

// Worlds execute serially in a dedicated Bun process. Restore even after a
// failing replay: minimization runs many worlds in this same process.
export function host(upstream, fault, trace) {
  const scope = new DisposableStack()
  function replace(obj, key, value) {
    const before = Object.getOwnPropertyDescriptor(obj, key)
    scope.defer(() => before ? Object.defineProperty(obj, key, before) : delete obj[key])
    Object.defineProperty(obj, key, { value, configurable: true, writable: true })
  }
  let serial = 0, violation, pushes = 0
  const { now, advance, timeout: deadline } = clock(1800000000000)
  const deny = name => () => { violation = name; check(false, name) }
  const pending = []
  function actor() {
    const ctx = context()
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
  const inbox = actor(), vault = actor(), runs = new Map(), sockets = new Set()
  vault.blockConcurrencyWhile = fn => vault.waitUntil(fn())
  vault.storage.get = async key => vault.storage.kv.get(key)
  inbox.getWebSockets = () => [...sockets]
  inbox.acceptWebSocket = socket => sockets.add(socket)
  let workspace, credentials
  const env = {
    LOCAL_TOKEN: 'simulation-only', APNS_PRIVATE_KEY: signingKey, APNS_TOPIC: 'test.relay',
    APNS_TEAM_ID: 'test', APNS_KEY_ID: 'test', CREDENTIALS: { getByName: () => credentials },
    ...upstream.env,
    WORKSPACES: { getByName: () => workspace },
    RUNS: { getByName(id) {
      if (!runs.has(id)) runs.set(id, new Run(actor(), env))
      return runs.get(id)
    } },
  }
  const dropped = new Error('lost RPC')
  let dispatch = fault.has(3), publish = fault.has(5), progress = fault.has(7)
  function boot() {
    credentials = new RelayCredentials(vault, env)
    workspace = new Workspace(inbox, env)
    for (const [id, run] of runs) runs.set(id, new Run(run.ctx, env))
    const finish = workspace.finish.bind(workspace)
    workspace.finish = async (...args) => {
      if (!publish) return finish(...args)
      publish = false
      if (fault.get(5) & 1) await finish(...args)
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
  const getRun = env.RUNS.getByName
  env.RUNS.getByName = id => {
    const run = getRun(id)
    if (!dispatch) return run
    return { cancel: () => run.cancel(), async enqueue(a) {
      dispatch = false
      if (fault.get(3) & 1) await run.enqueue(a)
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
    const queue = []
    for (const obj of [workspace, ...runs.values()]) {
      const at = await obj.ctx.storage.getAlarm()
      if (at !== null) queue.push({ obj, at })
    }
    if (!queue.length) return false
    check(++step <= 32, 'alarm queue did not quiesce')
    queue.sort((a, b) => a.at - b.at)
    const jitter = fault.get(6) ?? 0
    const { obj, at } = queue[step === 2 && jitter > 7 ? queue.length - 1 : 0]
    advance(Math.max(0, at - now()) + jitter * 101)
    await obj.ctx.storage.deleteAlarm()
    const kind = obj === workspace ? 'workspace' : 'run'
    trace.push([kind, now()])
    try {
      await obj.alarm()
      if (fault.has(4) && (step + fault.get(4)) % 2 === 0) {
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
  async function request(path, body, status = 200, headers = {}) {
    const response = await worker.fetch(new Request(`http://localhost/api/${path}`, {
      headers: { authorization: `Bearer ${env.LOCAL_TOKEN}`, 'content-type': 'application/json', ...headers },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    }), env)
    await drain()
    check(response.status === status, `${path.split('?')[0]} status ${status} expected`)
    if (status === 101) return response.webSocket
    if (status !== 204) return response.json()
  }
  let timeout = fault.has(13)
  async function fetch(url, options) {
    const endpoint = new URL(url instanceof Request ? url.url : url)
    if (endpoint.hostname === 'api.push.apple.com') {
      pushes++
      const raw = url instanceof Request ? await url.text() : options.body
      const body = JSON.parse(raw)
      if (body.aps?.alert?.body !== 'A task is complete.' || raw.includes('Trip')) violation = 'private push'
      return new Response(null, { status: fault.has(15) ? 410 : 200 })
    }
    if (timeout && ['api.openai.com', 'opencode.ai', 'api.anthropic.com'].includes(endpoint.hostname)) {
      timeout = false
      advance(120001)
      if (!options.signal.aborted) violation = 'missing model deadline'
      options.signal.throwIfAborted()
    }
    advance(5)
    const before = upstream.calls.length
    const response = await upstream.fetch(url, options).catch(deny('unexpected outbound request'))
    if (fault.has(10) && upstream.calls[before] === 'tools/call') throw dropped
    return response
  }
  try {
    replace(globalThis, 'Date', class extends Date {
      static now = now
      constructor(...args) { super(...(args.length ? args : [now()])) }
    })
    replace(performance, 'now', () => now() - 1800000000000)
    replace(crypto, 'getRandomValues', deny('ambient random bytes'))
    replace(crypto, 'randomUUID', () => `00000000-0000-4000-8000-${(++serial).toString(16).padStart(12, '0')}`)
    replace(Math, 'random', deny('ambient randomness'))
    replace(globalThis, 'fetch', fetch)
    replace(globalThis, 'setTimeout', deny('wall timer'))
    replace(globalThis, 'setInterval', deny('wall interval'))
    replace(AbortSignal, 'timeout', deadline)
    // Model only the Workers upgrade and frames.
    replace(globalThis, 'WebSocketPair', class {
      constructor() {
        const client = { frames: [] }
        const server = { send: text => client.frames.push(JSON.parse(text).revision), close: () => sockets.delete(server) }
        client.close = server.close
        return [client, server]
      }
    })
    replace(globalThis, 'Response', class extends Response {
      constructor(body, init) {
        if (init?.status === 101) return init
        super(body, init)
      }
    })
    boot()
    return { request, restart, advance, tick, drain, dropped, inbox,
      get pushes() { return pushes }, failAlarms(n) { alarmFailures = n },
      [Symbol.dispose]: () => scope.dispose() }
  } catch (e) { scope.dispose(); throw e }
}
