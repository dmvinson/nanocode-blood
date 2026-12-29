import assert from 'node:assert/strict'
import { test } from 'node:test'
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose'
import { notificationRequest, notifyCompletion } from './notifications.ts'

const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true })
const env = {
  APNS_TEAM_ID: 'test-team', APNS_KEY_ID: 'test-key', APNS_TOPIC: 'com.example.relay',
  APNS_PRIVATE_KEY: await exportPKCS8(privateKey),
}
const phone = crypto.randomUUID()
const token = 'aa'.repeat(32)
const other = 'bb'.repeat(32)

function workspace() {
  const data = new Map()
  const ctx = { storage: { kv: { get: key => data.get(key), put: (key, value) => data.set(key, value) } } }
  return {
    register: (token, installation = phone, config = env) => notificationRequest(new Request('https://example.org/api/notifications', {
      method: 'POST', body: JSON.stringify({ token, installation }),
    }), ctx, config),
    notify: (config = env) => notifyCompletion(ctx, config, 'private-thread'),
  }
}

test('only registered devices receive a generic alert with Apple provider token authentication', async t => {
  const { register, notify } = workspace()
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
  const [url, { method, headers, body }] = push.mock.calls[0].arguments
  assert.equal(url, `https://api.push.apple.com/3/device/${other}`)
  assert.equal(method, 'POST')
  assert.equal(headers['apns-topic'], env.APNS_TOPIC)
  assert.equal(headers['apns-push-type'], 'alert')
  assert.match(headers['apns-collapse-id'], /^[a-f0-9]{64}$/)
  assert.deepEqual(JSON.parse(body), { aps: { alert: { title: 'Relay', body: 'A task is complete.' }, sound: 'default' } })
  assert.match(headers.authorization, /^bearer /)
  const { protectedHeader } = await jwtVerify(headers.authorization.slice(7), publicKey, {
    issuer: env.APNS_TEAM_ID, algorithms: ['ES256'], maxTokenAge: '1h',
  })
  assert.equal(protectedHeader.kid, env.APNS_KEY_ID)
  await notify({ ...env, APNS_SANDBOX: '1' })
  assert.equal(push.mock.calls[1].arguments[0], `https://api.sandbox.push.apple.com/3/device/${other}`)
  const rotated = { ...env, APNS_KEY_ID: 'replacement' }
  await Promise.all([notify(rotated), notify(rotated)])
  const tokens = push.mock.calls.slice(2).map(call => call.arguments[1].headers.authorization)
  assert.equal(tokens.length, 2)
  assert.equal(tokens[0], tokens[1])
  assert.notEqual(tokens[0], headers.authorization)
  assert.equal((await register(null, phone, {})).status, 204)
  await notify()
  assert.equal(push.mock.callCount(), 4)
})

test('expired devices are removed, transient errors and refreshed registrations survive', async t => {
  const { register, notify } = workspace()
  await register(token)
  await register(other, crypto.randomUUID())
  const push = t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith(token)) return new Response(null, { status: 410 })
    throw new Error('offline')
  })
  await notify()
  assert.equal(push.mock.callCount(), 2)
  push.mock.mockImplementation(async () => Response.json({ reason: 'BadDeviceToken' }, { status: 400 }))
  await notify()
  assert.ok(push.mock.calls[2].arguments[0].endsWith(other))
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
