// From relay/: bun run build:worker && node provider/session-sim.mjs [uint32 seed] [local].
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workerModules } from './worker-modules.mjs'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'

const seed = Number(process.argv[2] ?? 42)
const local = process.argv[3] === 'local'
assert.equal(seed, seed >>> 0, 'expected a uint32 seed')
// Each authenticated state probe drives a new Run through the shared vault.
const modules = await workerModules({
  // The only scheduled callback is the issuer revocation retry. Advance the
  // worker clock instead of sleeping; leave signature and PKCE operations real.
  define: { Date: 'Clock', setTimeout: 'schedule', 'AbortSignal.timeout': 'virtual.timeout' },
  banner: { js: `let virtual; class Clock extends Date {
    static now() { return virtual.now() }
    constructor(...args) { super(...(args.length ? args : [virtual.now()])) }
  }
  function schedule(callback, delay) { virtual.advance(delay); queueMicrotask(callback) }` },
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { clock } from '../runtime/clock.mjs'
    import { ScheduledRun } from './run-worker.mjs'
    import router, { RelayCredentials as Credentials } from '../runtime/dist/${local ? 'local' : 'worker'}.mjs'
    virtual = clock(0)
    function advanceTo(time) { virtual.advance(time - virtual.now()) }
    export class Probe extends ScheduledRun {
      async infer(time, model) {
        advanceTo(time)
        const { publications } = await this.play({ bot: 'Scout', prompt: 'Probe', model })
        if (publications.length !== 1) throw Error('missing publication')
        const [reply] = publications
        if (reply.failed && !reply.text.startsWith('Connect ')) throw Error('unexpected provider failure')
        return reply.failed ? null : reply.text
      }
    }
    export class RelayCredentials extends Credentials {
      async seedLegacy() {
        await this.ctx.storage.deleteAll()
        await this.ctx.storage.put('grant', { clientId: 'issued', access: 'legacy', refresh: 'spent' })
      }
      async tick(time, callers) {
        advanceTo(time)
        this.remaining = callers
        return Object.fromEntries(await this.ctx.storage.list())
      }
      async accessToken() {
        const result = super.accessToken()
        if (this.remaining && --this.remaining === 0) await fetch('https://sim.test/joined')
        return result
      }
    }
    export default { async fetch(request, env) {
      const credentials = env.CREDENTIALS.getByName('chatgpt')
      if (new URL(request.url).pathname === '/legacy') {
        await credentials.seedLegacy()
        return new Response(null)
      }
      if (new URL(request.url).pathname === '/clock') {
        const { time, callers } = await request.json()
        advanceTo(time)
        return Response.json(await credentials.tick(time, callers))
      }
      const WORKSPACES = { getByName: () => ({
        async fetch() {
          const run = env.RUNS.getByName(request.headers.get('x-probe'))
          return Response.json(await run.infer(virtual.now(), request.headers.get('x-model') || 'gpt-6.3-astra'))
        }
      }) }
      return router.fetch(request, { ...env, WORKSPACES })
    } }
  ` },
})

const origin = 'https://relay.test'
const access = 'https://sim.cloudflareaccess.com'
const issuer = 'https://auth.openai.com'
const redirect = 'http://127.0.0.1:1455/auth/callback'
const owner = 'owner@example.test'
async function replay() {
  let state = seed, serial = 0, inference
  const trace = []
  function pick(items) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return items[Math.floor(state / 2 ** 32 * items.length)]
  }
  function order(items) {
    const result = []
    while (items.length) result.push(...items.splice(items.indexOf(pick(items)), 1))
    return result
  }
  let now = Date.UTC(2030, 0, 1)
  async function authority(iss, aud) {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const key = await exportJWK(publicKey)
    return {
      keys: kid => Response.json({ keys: [{ ...key, kid, alg: 'RS256' }] }),
      sign: (claims, kid = 'one') => new SignJWT({ iss, aud, sub: 'subscriber', iat: now / 1000,
        exp: now / 1000 + 86400, ...claims }).setProtectedHeader({ alg: 'RS256', kid }).sign(privateKey),
    }
  }
  const gate = await authority(access, 'relay')
  const siwc = await authority(issuer, 'issued')
  const clients = await Promise.all(['web', 'phone', 'mac'].map(sub => gate.sign({ email: owner, sub })))
  const stranger = await gate.sign({ email: 'other@example.test' })
  const expired = await gate.sign({ email: owner, exp: now / 1000 })
  let attempt, device, fault, blocked, ioError
  let version = 0, exchanges = 0, rotations = 0, revocations = 0
  const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
  async function outboundService(req) {
    try {
      if (req.url === 'https://api.openai.com/v1/responses') {
        assert.equal(req.headers.get('authorization'), `Bearer access-${version}`)
        const body = await req.json()
        assert.equal(body.stream, true)
        assert.equal(body.store, false)
        return new Response(`data: {"type":"response.output_text.delta","delta":"grant-${version}"}\n\ndata: {"type":"response.completed","response":{"output":[]}}\n\n`)
      }
      if (req.url.endsWith('/messages') || req.url.endsWith('/chat/completions')) {
        assert.equal(req.headers.get('x-api-key') ?? req.headers.get('authorization'), inference.first)
        inference.started.resolve()
        await inference.release.promise
        return new Response(null, { status: 401 })
      }
      if (req.url === 'https://sim.test/joined') {
        blocked.joined = true
        blocked.release.resolve()
        return new Response(null)
      }
      if (req.url === `${access}/cdn-cgi/access/certs`) return fault === 'access-keys' ? new Response(null, { status: 503 }) : gate.keys('one')
      if (req.url === `${issuer}/.well-known/jwks.json`) {
        if (fault === 'keys') return Response.json({}, { status: 503 })
        return siwc.keys(String(version))
      }
      if (req.url === `${issuer}/api/accounts/oauth/revoke`) {
        revocations++
        assert.equal(req.method, 'POST')
        assert.deepEqual(Object.fromEntries(new URLSearchParams(await req.text())), {
          client_id: 'issued', token_type_hint: 'refresh_token', token: `refresh-${version}`,
        })
        return new Response(null, { status: fault === 'revoke-outage' ? 503 : 200 })
      }
      assert.equal(req.url, `${issuer}/api/accounts/oauth/token`)
      const form = new URLSearchParams(await req.text())
      assert.equal(form.get('resource'), 'https://api.openai.com/v1')
      assert.equal(form.get('client_id'), 'issued')
      if (form.get('grant_type') === 'authorization_code') {
        exchanges++
        assert.equal(form.get('redirect_uri'), redirect)
        assert.equal(form.get('code'), 'sim')
        assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), attempt.get('code_challenge'))
      } else {
        rotations++
        assert.equal(form.get('grant_type'), 'refresh_token')
        assert.equal(form.get('refresh_token'), `refresh-${version}`)
        if (blocked) {
          blocked.started.resolve()
          await blocked.release.promise
        }
        if (fault === 'outage') return Response.json({}, { status: 503 })
        if (fault === 'revoked') return Response.json({ error: 'invalid_grant' }, { status: 400 })
      }
      version++
      const nonce = form.get('grant_type') === 'authorization_code' ? attempt.get('nonce') : undefined
      const id_token = await siwc.sign({ nonce, sub: fault === 'switch' ? 'other' : 'subscriber',
        ...fault?.claims }, String(version))
      return Response.json({ token_type: 'Bearer', access_token: `access-${version}`,
        refresh_token: `refresh-${version}`, expires_in: 600, scope: fault?.scope ?? scope, id_token })
    } catch (error) {
      ioError ??= error // A transport exception can otherwise look like an expected outage.
      return Response.json({}, { status: 500 })
    }
  }

  const store = await mkdtemp(join(tmpdir(), 'relay-session-'))
  let mf
  async function advance(seconds, callers = 0) {
    now += seconds * 1000
    const response = await mf.dispatchFetch(origin + '/clock', { method: 'POST', body: JSON.stringify({ time: now, callers }) })
    return response.json()
  }
  async function boot() {
    mf = new Miniflare(convertV4MiniflareOptions({
      modules, compatibilityDate: '2026-06-01',
      bindings: { ACCESS_TEAM: 'sim', ACCESS_AUD: 'relay', OWNER_EMAIL: owner, WORKSPACE_ORIGIN: origin },
      durableObjects: { CREDENTIALS: { className: 'RelayCredentials', useSQLite: true }, RUNS: { className: 'Probe', useSQLite: true } },
      resourcePersistencePath: store, outboundService,
    }))
    return advance(0)
  }
  async function request(path, method = 'GET', client = pick(clients), status = 200, url, source = origin, model = '') {
    const id = ++serial
    const response = await mf.dispatchFetch(`${local ? 'http://relay.test' : origin}/api/${path}`, {
      method, body: url && JSON.stringify(typeof url === 'string' ? { url } : url),
      headers: { origin: source, 'content-type': 'application/json', 'cf-access-jwt-assertion': client, 'x-probe': String(id), 'x-model': model },
    })
    const data = await response.json()
    if (ioError) throw ioError
    if (data?.snapshot) assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.ok([status].flat().includes(response.status), `${method} ${path}: expected ${status}, received ${response.status}`)
    trace[id - 1] = [method, path, clients.indexOf(client), response.status, data?.connected, data?.recover, data?.zen, data?.anthropic]
    return data
  }
  async function login(registered = true) {
    const { url } = await request('credential/login', 'POST')
    attempt = new URL(url).searchParams
    assert.equal(attempt.get('client_id'), registered ? 'issued' : 'dynamic_agent_client')
    device ??= attempt.get('ext_agent_host_id')
    assert.match(device, /^urn:uuid:/)
    assert.equal(attempt.get('ext_agent_host_id'), device)
    return `${redirect}?state=${attempt.get('state')}&code=sim${registered ? '' : '&client_id=issued'}`
  }
  const finish = (url, status, client) => request('credential/callback', 'POST', client, status, url)
  async function burst(expected, hold = false) {
    const callers = [...clients, ...Array.from({ length: pick([0, 2, 5]) }, () => pick(clients))]
    // Keep the issuer blocked until every caller has entered the real RPC, without sleeps.
    if (hold) {
      blocked = { started: Promise.withResolvers(), release: Promise.withResolvers() }
      await advance(0, callers.length)
    }
    const results = await Promise.all(callers.map(async client => {
      const result = await request('state', 'GET', client)
      if (hold) assert.ok(blocked.joined, 'caller finished before refresh barrier')
      return result
    }))
    blocked = undefined
    assert.deepEqual(results, callers.map(() => expected?.replace('access-', 'grant-') ?? null))
  }

  console.log(`session-sim seed=${seed} local=${local}`)
  try {
    await boot()
    fault = 'access-keys'
    await request('credential', 'GET', clients[0], 503)
    fault = undefined
    if (local) {
      const foreign = await mf.dispatchFetch('http://other.test/api/credential', {
        headers: { 'x-forwarded-host': 'relay.test', 'cf-access-jwt-assertion': clients[0] },
      })
      assert.equal(foreign.status, 403)
    }
    const stale = await login(false)
    const current = await login(false)
    await finish(stale, 400)
    await advance(pick([600, 601]))
    await finish(current, 400)
    const valid = await login(false)
    for (const suffix of order(['', '&state=duplicate', '#fragment'])) {
      await finish(valid + suffix, suffix ? 400 : 401, suffix ? pick(clients) : stranger)
      assert.equal(exchanges, 0)
    }
    await advance(599)
    await finish(valid, 200)
    await finish(valid, 400)
    assert.equal(exchanges, 1)
    for (const client of order(['', stranger, expired])) {
      for (const [path, method] of order([['credential', 'GET'], ['state', 'GET'], ['credential', 'DELETE']])) {
        await request(path, method, client, 401)
        assert.equal((await request('credential')).connected, true)
      }
    }
    await request('credential', 'DELETE', clients[0], 403, undefined, 'https://other.test')
    for (const name of order(['zen', 'anthropic'])) {
      const path = `credential/${name}`
      await request(path, 'POST', stranger, 401, { key: 'foreign' })
      await request(path, 'POST', clients[0], 403, { key: 'foreign' }, 'https://other.test')
      const key = '!' + 'x'.repeat(1022) + '~'
      assert.equal((await request(path, 'POST', clients[1], 200, { key }))[name], true)
      inference = { first: name === 'zen' ? `Bearer ${key}` : key, started: Promise.withResolvers(), release: Promise.withResolvers() }
      const pending = request('state', 'GET', clients[2], 200, undefined, origin, name === 'zen' ? 'zen:glm-5.3' : 'anthropic:claude-sonnet-5-5')
      await Promise.race([inference.started.promise, pending.then(() => assert.fail('missing model request'))])
      for (const bad of order(['wrong\nheader', 'a b', 'a\x7fb', key + 'x', 'x'.repeat(4096)])) {
        await request(path, 'POST', clients[1], bad.length === 4096 ? 413 : 400, { key: bad })
        assert.equal((await request('credential'))[name], true)
      }
      const status = await request(path, 'POST', clients[1], 200, { key: `new-${name}` })
      assert.ok(!JSON.stringify(status).includes(`new-${name}`))
      inference.release.resolve()
      assert.equal(await pending, null)
      assert.equal((await request('credential'))[name], true)
    }
    const accounts = { local, zen: true, anthropic: true }
    for (const client of clients) assert.deepEqual(await request('credential', 'GET', client),
      { ...accounts, connected: true, expires: now + 600000 })
    const boundary = pick([419, 419.999])
    await advance(boundary)
    await burst('access-1')
    assert.equal(rotations, 0)
    await advance(420 - boundary)
    await burst('access-2', true)
    assert.equal(rotations, 1)

    const events = ['keys', 'outage', 'revoked', 'disconnect', 'evict']
    while (events.length) {
      const event = pick(events)
      events.splice(events.indexOf(event), 1)
      console.log(`${event} grant=${version}`)
      const before = rotations
      const next = version + 1
      if (event === 'evict') {
        const saved = await advance(0)
        const { ['local-session']: session, ...metadata } = saved
        assert.deepEqual(metadata, { device: device.slice('urn:uuid:'.length), registration: { clientId: 'issued', subject: 'subscriber' },
          'key:zen': 'new-zen', 'key:anthropic': 'new-anthropic' })
        assert.equal(!!session, local)
        await mf.dispose()
        assert.deepEqual(await boot(), saved)
        for (const client of clients) assert.deepEqual(await request('credential', 'GET', client),
          { ...accounts, connected: local, ...(local && { expires: session.grant.expires }) })
        console.log(`restart: phone, web and Mac agree: zen=true anthropic=true chatgpt=${local}`)
        if (local) {
          await burst(`access-${version}`)
          assert.equal((await request('credential', 'DELETE')).revoked, true)
          await mf.dispose()
          await boot()
        }
        await burst(null)
        assert.equal(rotations, before)
        fault = 'switch'
        await finish(await login(), 502)
        fault = undefined
      } else {
        await advance(pick([600, 601, 900]))
        if (event === 'disconnect') {
          blocked = { started: Promise.withResolvers(), release: Promise.withResolvers() }
          const pending = request('state')
          await Promise.race([blocked.started.promise, pending.then(() => assert.fail('refresh never started'))])
          assert.equal((await request('credential', 'DELETE')).revoked, false)
          blocked.release.resolve()
          assert.equal(await pending, null)
          blocked = undefined
        } else {
          fault = event
          await burst(null, true)
          fault = undefined
        }
        assert.equal(rotations, before + 1)
        if (event === 'outage' || event === 'keys') {
          assert.equal((await request('credential')).connected, true)
          if (local) {
            await mf.dispose()
            const saved = await boot()
            if (event === 'keys') assert.equal(saved['local-session'].verification.received, new Date(now).toISOString())
          }
          await burst(`access-${next}`)
          assert.equal(rotations, before + (event === 'keys' ? 1 : 2))
          continue
        }
      }
      assert.deepEqual(await request('credential'), { ...accounts, connected: false })
      await burst(null)
      await finish(await login(), 200)
      await burst(`access-${version}`)
    }
    if (local) {
      await request('credential/restore', 'POST', clients[1], 409, { snapshot: 'foreign' })
    } else {
      const restore = (snapshot, status = 200, client = clients[1], disconnect = false) =>
        request('credential/restore', 'POST', client, status, { snapshot, disconnect })
      const connect = async () => {
        const url = await login()
        const result = await finish({ url, device: true }, 200, clients[1])
        assert.equal(typeof result.snapshot, 'string')
        return result.snapshot
      }
      const restart = async () => {
        await mf.dispose()
        const saved = await boot()
        assert.deepEqual(Object.keys(saved).sort(), ['device', 'key:anthropic', 'key:zen', 'registration', 'verifier'])
        assert.match(saved.verifier, /^[A-Za-z0-9_-]{43}$/)
        assert.doesNotMatch(JSON.stringify(saved), /access-|refresh-|id_token|verification/)
        assert.deepEqual(await request('credential'), { ...accounts, connected: false, recover: true })
      }
      const initial = await connect()
      await restart()
      for (const foreign of order([true, false])) {
        await restore(initial + (foreign ? '' : ' '), foreign ? 401 : 409, foreign ? stranger : pick(clients))
        if (pick([true, false])) await restart()
      }
      await burst(null)
      const count = rotations
      await restore(initial)
      assert.deepEqual(await request('credential'), { ...accounts, connected: true, recover: false, expires: now + 600000 })
      await burst(`access-${version}`)
      assert.equal(rotations, count)
      await advance(600)
      assert.deepEqual(await request('credential'), { ...accounts, connected: false, recover: true })
      await burst(null)
      assert.equal(rotations, count)
      fault = 'outage'
      await restore(initial, 503)
      fault = 'keys'
      const pending = await restore(initial, 202)
      fault = undefined
      await restart()
      await restore(initial, 409)
      const rotated = await restore(pending.snapshot)
      await burst(`access-${version}`)
      assert.equal(rotations, count + 2)
      await restart()
      assert.deepEqual(await restore(rotated.snapshot, 200, clients[1], true), { connected: false, revoked: true })
      await restore(rotated.snapshot, 409)
      await burst(null)
      const revoked = await connect()
      await advance(600)
      fault = 'revoked'
      await restore(revoked, 409)
      fault = undefined
      await restore(revoked, 409)
      await burst(null)
      const staleDevice = await connect()
      assert.equal((await request('credential', 'DELETE')).revoked, true)
      await restore(staleDevice, 409)
      const duplicate = await connect()
      await advance(420)
      const prior = rotations
      const results = await Promise.all([1, 2].map(() => request('credential/restore', 'POST', clients[1],
        [200, 409], { snapshot: duplicate })))
      // The callers are identical. Either may win, but exactly one must win.
      const pair = trace.splice(-2).sort((a, b) => a[3] - b[3])
      assert.deepEqual(pair.map(row => row[3]), [200, 409])
      trace.push(...pair)
      assert.equal(results.filter(r => r.snapshot).length, 1)
      assert.equal(rotations, prior + 1)
      // Lose the replacement response. The spent snapshot must not rotate again.
      await restart()
      await restore(duplicate, 409)
      assert.equal(rotations, prior + 1)
      assert.deepEqual(await finish(await login(), 200), { connected: true })
      console.log('device: eviction, rotation, key outage, revocation and stale replay checked')
    }
    for (const name of ['zen', 'anthropic']) {
      await request(`credential/${name}`, 'DELETE', clients[2])
      assert.equal((await request('credential', 'GET', clients[0]))[name], false)
    }
    fault = 'revoke-outage'
    const before = revocations
    assert.deepEqual(await request('credential', 'DELETE'), { connected: false, revoked: false })
    assert.equal(revocations, before + 2)
    await burst(null)
    // An upgrade may retain the issued client, never an unverified grant.
    assert.equal((await mf.dispatchFetch(origin + '/legacy', { method: 'POST' })).status, 200)
    await mf.dispose()
    assert.deepEqual(await boot(), { registration: { clientId: 'issued' } })
    await burst(null)
    device = undefined
    for (const claims of order([{ nonce: undefined }, { azp: 'other' }, { aud: ['issued', 'other'] },
      { sub: ' ' }, { exp: now / 1000 - 5 }, { iss: 'other' }, { iat: undefined }])) {
      fault = { claims }
      await finish(await login(), 502)
      await burst(null)
      assert.deepEqual((await advance(0)).registration, { clientId: 'issued' })
    }
    fault = { scope: 'openid' }
    await finish(await login(), 502)
    assert.deepEqual((await advance(0)).registration, { clientId: 'issued', subject: 'subscriber' })
    await burst(null)
    fault = undefined
    await finish(await login(), 200)
    console.log(`ok: ${clients.length} clients, ${exchanges} exchanges, ${rotations} refresh requests`)
    return { trace, exchanges, rotations, revocations }
  } finally {
    inference?.release.resolve()
    blocked?.release.resolve()
    await mf?.dispose()
    await rm(store, { recursive: true, force: true })
  }
}

assert.deepEqual(await replay(), await replay())
