import assert from 'node:assert/strict'
import { host } from '../runtime/world-host.mjs'

// Only the remote service is scripted. Exercise the public callback route,
// workspace storage and discovery, including eviction during consent.
export async function oauth(view, trace) {
  const issuer = 'https://login.test', resource = 'https://notes.test/private'
  let exchanges = 0
  using world = host({ calls: [], async fetch(url, options) {
    if (url === 'https://notes.test/.well-known/oauth-protected-resource/private')
      return Response.json({ resource, authorization_servers: [issuer] })
    if (url === `${issuer}/.well-known/oauth-authorization-server`)
      return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
        code_challenge_methods_supported: ['S256'] })
    if (url === `${issuer}/token`) {
      exchanges++
      return Response.json({ access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 3600 })
    }
    assert.equal(url, resource)
    if (!options.headers.authorization) return new Response(null, { status: 401 })
    assert.equal(options.headers.authorization, 'Bearer synthetic-token')
    const { method, id } = JSON.parse(options.body)
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
      : { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }
    return Response.json({ jsonrpc: '2.0', id, result })
  } }, {}, trace, { randomUrl: () => 'v'.repeat(43) })
  await world.drain()
  for (const native of [true, false]) {
    const name = native ? 'Phone' : 'Web'
    const screen = view({ state: await world.request('state'), page: 'connections', thread: 'scout' })
    assert.ok(screen.rows.some(row => row.kind === 'setup'))
    for (const cancel of [true, false]) {
      const { authorizeUrl } = await world.request('mcp', { type: 'connect', native, name,
        target: { type: 'http', url: resource, auth: { type: 'oauth', clientId: 'relay' } } })
      const params = new URL(authorizeUrl).searchParams
      assert.equal(params.get('redirect_uri'), 'http://localhost/mcp-callback')
      await world.restart()
      const path = `/mcp-callback?state=${params.get('state')}&native=${!native}&${cancel ? 'error=access_denied' : 'code=sample'}`
      assert.equal((await world.exchange(path, undefined, { authorization: '' })).status, 401)
      const response = await world.exchange(path)
      const destination = native ? `relay://mcp-callback${cancel ? '?error=1' : ''}` : cancel ? null : '/#connections'
      assert.equal(response.status, destination ? 303 : 400)
      assert.equal(response.headers.get('location'), destination)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal((await world.exchange(path)).status, 400)
      const state = await world.request('state')
      const server = state.mcp.connections.find(c => c.name === name)
      if (cancel) assert.equal(server, undefined)
      else assert.equal(server.tools[0].name, 'read')
      assert.doesNotMatch(JSON.stringify(state), /synthetic-token|verifier|notes\.test/)
      trace.push([name, cancel, destination, state.revision])
    }
  }
  assert.equal(exchanges, 2)
}
