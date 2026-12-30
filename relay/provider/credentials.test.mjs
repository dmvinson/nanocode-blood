import assert from 'node:assert/strict'
import { test } from 'node:test'
import { workerModules } from './worker-modules.mjs'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'

const issuer = 'https://auth.openai.com'
const redirect = 'http://127.0.0.1:1455/auth/callback'
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const jwks = { keys: [{ ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' }] }
const issued = 2200000000
const modules = await workerModules({
  define: { Date: 'Clock' },
  banner: { js: `class Clock extends Date {
    static now() { return ${issued * 1000} }
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
  }` },
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { invoke } from '../runtime/dist/bridge.mjs'
    import { RelayCredentials as Credentials } from '../runtime/dist/worker.mjs'
    export class RelayCredentials extends Credentials {
      async burst() { return Promise.all(Array.from({ length: 5 }, () => this.accessToken())) }
    }
    export default { async fetch(request, env) {
      if (new URL(request.url).pathname === '/burst') {
        return Response.json(await env.CREDENTIALS.getByName('chatgpt').burst())
      }
      if (new URL(request.url).pathname === '/access') {
        return Response.json(await env.CREDENTIALS.getByName('chatgpt').accessToken())
      }
      return invoke({ env, local: {} }, 'relay_credential_route', [request])
    } }
  ` },
})

function fixture(t) {
  const mock = { claims: {}, key: privateKey, scope, exchanges: 0, refreshes: [] }
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules, compatibilityDate: '2026-06-01',
    durableObjects: { CREDENTIALS: { className: 'RelayCredentials', useSQLite: true } },
    outboundService: req => issuerResponse(req).catch(error => {
      mock.error ??= error
      return new Response(null, { status: 500 })
    }),
  }))
  async function issuerResponse(req) {
    if (req.url === `${issuer}/.well-known/jwks.json`) return mock.jwks?.() ?? Response.json(jwks)
    if (req.url === `${issuer}/api/accounts/oauth/revoke`) return new Response(null)
    assert.equal(req.url, `${issuer}/api/accounts/oauth/token`)
    const fields = new URLSearchParams(await req.text())
    assert.equal(fields.get('client_id'), 'issued')
    if (fields.get('grant_type') === 'refresh_token') {
      assert.equal(fields.has('scope'), false)
      mock.refreshes.push(fields.get('refresh_token'))
      return mock.refresh()
    }
    mock.exchanges++
    assert.equal(fields.get('redirect_uri'), redirect)
    const id_token = await new SignJWT({ iss: issuer, aud: 'issued', sub: 'owner', nonce: mock.nonce,
      exp: issued + 600, ...mock.claims })
      .setIssuedAt(issued).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).sign(mock.key)
    return Response.json({ token_type: 'Bearer', access_token: 'old', refresh_token: 'first',
      expires_in: 60, scope: mock.scope, id_token })
  }
  t.after(async () => {
    await mf.dispose()
    if (mock.error) throw mock.error
  })
  const request = (path, method = 'GET', url) => mf.dispatchFetch(`https://relay.test${path}`, {
    method, body: url && JSON.stringify({ url }),
  })
  return {
    mock,
    async start() {
      const { url } = await (await request('/api/credential/login', 'POST')).json()
      const p = new URL(url).searchParams
      assert.equal(p.get('redirect_uri'), redirect)
      assert.equal(p.get('scope'), scope)
      mock.nonce = p.get('nonce')
      return { p, callback: `${redirect}?state=${p.get('state')}&code=sample` }
    },
    finish: async url => (await request('/api/credential/callback', 'POST', url)).status,
    connected: async () => (await (await request('/api/credential')).json()).connected,
    disconnect: () => request('/api/credential', 'DELETE'),
    access: async () => (await request('/access')).json(),
    burst: async () => (await request('/burst')).json(),
  }
}

test('binds the exact callback, issued client and verified owner across disconnect', async t => {
  const { mock, start, finish, connected, disconnect } = fixture(t)
  for (const extra of ['', '&client_id=dynamic_agent_client', '&client_id=a&client_id=b', '&error=access_denied']) {
    const { callback } = await start()
    assert.equal(await finish(callback + extra), 400)
    assert.equal(await finish(callback + '&client_id=issued'), 400)
  }
  const first = await start()
  assert.equal(first.p.get('client_id'), 'dynamic_agent_client')
  assert.equal(first.p.get('agent_name_hint'), 'Relay')
  const url = first.callback + '&client_id=issued'
  for (const invalid of [url.replace('1455', '1456'), url.replace('127.0.0.1', 'localhost'), url + '&state=x', url + '#x']) {
    assert.equal(await finish(invalid), 400)
  }
  assert.equal(mock.exchanges, 0)
  assert.equal(await finish(url), 200)
  await disconnect()
  assert.equal(await connected(), false)
  const second = await start()
  assert.equal(second.p.get('client_id'), 'issued')
  assert.equal(second.p.has('agent_name_hint'), false)
  assert.equal(second.p.get('ext_agent_host_id'), first.p.get('ext_agent_host_id'))
  for (const field of ['nonce', 'state', 'code_challenge']) assert.notEqual(second.p.get(field), first.p.get(field))
  assert.equal(await finish(second.callback + '&client_id=other'), 400)
  assert.equal(mock.exchanges, 1)
  mock.claims = { sub: 'someone-else' }
  assert.equal(await finish((await start()).callback), 502)
  assert.equal(await connected(), false)
  mock.claims = {}
  assert.equal(await finish((await start()).callback), 200)
})

test('rejects forged, expired, mismatched and under-scoped grants', async t => {
  const { mock, start, finish, connected } = fixture(t)
  const attempt = async () => finish((await start()).callback + '&client_id=issued&scope=chatgpt.tokens.use.direct')
  mock.key = (await generateKeyPair('RS256')).privateKey
  assert.equal(await attempt(), 502)
  mock.key = privateKey
  for (const claims of [{ iss: 'wrong' }, { aud: 'wrong' }, { exp: 1 }, { sub: '' }, { nonce: 'wrong' }, { nonce: undefined }]) {
    mock.claims = claims
    assert.equal(await attempt(), 502)
    assert.equal(await connected(), false)
  }
  mock.claims = {}
  for (const missing of ['openid', 'resource.invoke', 'offline_access', 'chatgpt.tokens.use.direct']) {
    mock.scope = scope.replace(missing, 'different')
    assert.equal(await attempt(), 502)
    assert.equal(await connected(), false)
  }
  assert.equal((await start()).p.get('client_id'), 'issued')
})

test('shares a failed refresh across concurrent requests and retries later', async t => {
  const { mock, start, finish, access, burst } = fixture(t)
  assert.equal(await finish((await start()).callback + '&client_id=issued'), 200)
  mock.refresh = () => Response.json({}, { status: 503 })
  assert.deepEqual(await burst(), Array(5).fill(null))
  assert.deepEqual(mock.refreshes, ['first'])
  mock.refresh = () => Response.json({ token_type: 'Bearer', access_token: 'new', refresh_token: 'second', expires_in: 3600 })
  assert.equal(await access(), 'new')
  assert.deepEqual(mock.refreshes, ['first', 'first'])
})

test('disconnect discards an in-flight rotation', async t => {
  const { mock, start, finish, access, disconnect, connected } = fixture(t)
  assert.equal(await finish((await start()).callback + '&client_id=issued'), 200)
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  mock.refresh = () => {
    started.resolve()
    return response.promise
  }
  const result = access()
  await started.promise
  await disconnect()
  response.resolve(Response.json({ token_type: 'Bearer', access_token: 'new', refresh_token: 'second', expires_in: 3600 }))
  assert.equal(await result, null)
  assert.equal(await connected(), false)
})

for (const sub of ['owner', 'someone-else']) {
  test(`rechecks rotated identity (${sub}) after JWKS outage without replaying the spent token`, async t => {
    const { mock, start, finish, access, connected } = fixture(t)
    assert.equal(await finish((await start()).callback + '&client_id=issued'), 200)
    const id_token = await new SignJWT({ iss: issuer, aud: 'issued', sub }).setIssuedAt(issued).setExpirationTime(issued + 600)
      .setProtectedHeader({ alg: 'RS256', kid: 'rotated' }).sign(privateKey)
    mock.refresh = () => Response.json({ token_type: 'Bearer', access_token: 'new', refresh_token: 'second', expires_in: 3600, id_token })
    mock.jwks = () => Response.json({}, { status: 503 })
    assert.equal(await access(), null)
    assert.equal(await access(), null)
    assert.equal(await connected(), true)
    mock.jwks = () => Response.json({ keys: [{ ...jwks.keys[0], kid: 'rotated' }] })
    assert.equal(await access(), sub === 'owner' ? 'new' : null)
    assert.equal(await connected(), sub === 'owner')
    assert.deepEqual(mock.refreshes, ['first'])
  })
}

test('retries transient refresh failures, rotates, and reconnects only after terminal errors', async t => {
  const { mock, start, finish, connected, access } = fixture(t)
  assert.equal(await finish((await start()).callback + '&client_id=issued'), 200)
  mock.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 503 })
  assert.equal(await access(), null)
  assert.equal(await connected(), true)
  mock.refresh = () => Response.json({ token_type: 'Bearer', access_token: 'new', refresh_token: 'second', expires_in: 60 })
  assert.equal(await access(), 'new')
  mock.refresh = () => Response.json({ error: { code: 'refresh_token_invalidated' } }, { status: 401 })
  assert.equal(await access(), null)
  assert.equal(await connected(), false)
  assert.deepEqual(mock.refreshes, ['first', 'first', 'second'])
  const next = await start()
  assert.equal(next.p.get('client_id'), 'issued')
  assert.equal(await finish(next.callback), 200)
  mock.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
  assert.equal(await access(), null)
  assert.equal(await connected(), false)
})
