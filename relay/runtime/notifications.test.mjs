import assert from 'node:assert/strict'
import { test } from 'node:test'
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose'
import { Workspace, context, legacyInbox, simulation } from './simulation.mjs'

const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true })
const env = {
  APNS_TEAM_ID: 'test-team', APNS_KEY_ID: 'test-key', APNS_TOPIC: 'com.example.relay',
  APNS_PRIVATE_KEY: await exportPKCS8(privateKey),
}
const phone = '00000000-0000-4000-8000-000000000001'
const token = 'aa'.repeat(32)
const other = 'bb'.repeat(32)

function workspace(t) {
  // Keep real ES256 signing and verification at this boundary. Only the
  // generated signature bytes vary; neither the key nor tokens enter a trace.
  let serial = 2
  t.mock.method(Date, 'now', () => 1800000000000)
  t.mock.method(crypto, 'randomUUID', () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`)
  const { Run } = simulation({ now: Date.now, sleep: async () => {} })
  const ctx = context(legacyInbox())
  const actor = new Workspace(ctx, env)
  const runs = new Map()
  const RUNS = { getByName(id) {
    if (!runs.has(id)) runs.set(id, new Run(context(), { RELAY_FIXTURES: '1', WORKSPACES: { getByName: () => actor } }))
    return runs.get(id)
  } }
  const deliveries = []
  ctx.waitUntil = task => deliveries.push(task)
  return {
    register(token, installation = phone, config = env) {
      actor.env = config
      return actor.fetch(new Request('https://example.org/api/notifications', {
        method: 'POST', body: JSON.stringify({ token, installation }),
      }))
    },
    async notify(config = env) {
      actor.env = { ...config, RUNS }
      const response = await actor.fetch(new Request('https://example.org/api/command', {
        method: 'POST', body: JSON.stringify({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'private' }),
      }))
      const assignment = ctx.storage.kv.get((await response.json()).runs.at(-1).id)
      await actor.alarm()
      await runs.get(assignment.attempt).alarm()
      await Promise.all(deliveries.splice(0))
    },
  }
}

test('only registered devices receive a generic alert with Apple provider token authentication', async t => {
  const { register, notify } = workspace(t)
  const push = t.mock.method(globalThis, 'fetch', async () => new Response())
  await notify()
  assert.equal((await register(token, phone, {})).status, 503)
  assert.equal((await register(token, phone, { ...env, APNS_PRIVATE_KEY: 'invalid' })).status, 503)
  for (const invalid of [undefined, 1, '', 'https://example.org', token + '/']) {
    assert.equal((await register(invalid)).status, 400)
  }
  assert.equal((await register(token, '')).status, 400)
  assert.equal((await register(token)).status, 204)
  await register(other)
  await register(other)
  await notify({})
  assert.equal(push.mock.callCount(), 0)
  await notify()
  assert.equal(push.mock.callCount(), 1)
  const [request] = push.mock.calls[0].arguments
  const { url, method } = request
  const headers = Object.fromEntries(request.headers)
  assert.equal(url, `https://api.push.apple.com/3/device/${other}`)
  assert.equal(method, 'POST')
  assert.equal(headers['apns-topic'], env.APNS_TOPIC)
  assert.equal(headers['apns-push-type'], 'alert')
  assert.match(headers['apns-collapse-id'], /^[a-f0-9]{64}$/)
  assert.deepEqual(await request.json(), { aps: { alert: { title: 'Relay', body: 'A task is complete.' }, sound: 'default' } })
  assert.match(headers.authorization, /^bearer /)
  const { protectedHeader } = await jwtVerify(headers.authorization.slice(7), publicKey, {
    issuer: env.APNS_TEAM_ID, algorithms: ['ES256'], maxTokenAge: '1h', currentDate: new Date(Date.now()),
  })
  assert.equal(protectedHeader.kid, env.APNS_KEY_ID)
  await notify({ ...env, APNS_SANDBOX: '1' })
  assert.equal(push.mock.calls[1].arguments[0].url, `https://api.sandbox.push.apple.com/3/device/${other}`)
  const rotated = { ...env, APNS_KEY_ID: 'replacement' }
  await Promise.all([notify(rotated), notify(rotated)])
  const tokens = push.mock.calls.slice(2).map(call => call.arguments[0].headers.get('authorization'))
  assert.equal(tokens.length, 2)
  assert.ok(tokens[0] === tokens[1], 'concurrent deliveries should reuse the rotated provider token')
  assert.ok(tokens[0] !== headers.authorization, 'rotation should invalidate the previous provider token')
  assert.equal((await register(null, phone, {})).status, 204)
  await notify()
  assert.equal(push.mock.callCount(), 4)
})

test('expired devices are removed, transient errors and refreshed registrations survive', async t => {
  const { register, notify } = workspace(t)
  await register(token)
  await register(other, '00000000-0000-4000-8000-000000000002')
  const push = t.mock.method(globalThis, 'fetch', async ({ url }) => {
    if (url.endsWith(token)) return new Response(null, { status: 410 })
    throw new Error('offline')
  })
  await notify()
  assert.equal(push.mock.callCount(), 2)
  push.mock.mockImplementation(async () => Response.json({ reason: 'BadDeviceToken' }, { status: 400 }))
  await notify()
  assert.ok(push.mock.calls[2].arguments[0].url.endsWith(other))
  await notify()
  assert.equal(push.mock.callCount(), 3)
  await register(token)
  push.mock.mockImplementation(async () => {
    await register(token)
    return new Response(null, { status: 410 })
  })
  await notify()
  await notify()
  assert.equal(push.mock.callCount(), 5)
})
