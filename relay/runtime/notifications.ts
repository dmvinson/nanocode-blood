import { importPKCS8, SignJWT } from 'jose'

export interface NotificationEnv {
  APNS_TEAM_ID?: string
  APNS_KEY_ID?: string
  APNS_PRIVATE_KEY?: string
  APNS_TOPIC?: string
  APNS_SANDBOX?: string
}

type Device = { installation: string; token: string; registration: string }

function devices(ctx: DurableObjectState) {
  return ctx.storage.kv.get<Device[]>('apns') ?? []
}

// Apple requires reuse of provider tokens and rejects tokens older than one hour.
let cached: { team: string; kid: string; key: string; expires: number; jwt: Promise<string> } | undefined

async function providerToken(env: NotificationEnv) {
  const { APNS_TEAM_ID: team, APNS_KEY_ID: kid, APNS_PRIVATE_KEY: key, APNS_TOPIC } = env
  if (!team || !kid || !key || !APNS_TOPIC) return
  if (cached?.team === team && cached.kid === kid && cached.key === key && cached.expires > Date.now()) {
    return cached.jwt
  }
  const jwt = importPKCS8(key.replace(/\\n/g, '\n'), 'ES256').then(signingKey =>
    new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid }).setIssuer(team).setIssuedAt().sign(signingKey))
  cached = { team, kid, key, jwt, expires: Date.now() + 50 * 60_000 }
  jwt.catch(() => { if (cached?.jwt === jwt) cached = undefined })
  return jwt
}

export async function notificationRequest(request: Request, ctx: DurableObjectState, env: NotificationEnv): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405 })
  const { installation, token } = await request.json<{ installation?: unknown; token?: unknown }>().catch(() => null) ?? {}
  if (typeof installation !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(installation) ||
      (token !== null && (typeof token !== 'string' || !/^(?:[a-f0-9]{2}){16,256}$/.test(token)))) {
    return Response.json({ error: 'Invalid notification registration' }, { status: 400 })
  }
  if (token && !await providerToken(env).catch(() => undefined)) {
    return Response.json({ error: 'Notifications unavailable' }, { status: 503 })
  }
  const next = devices(ctx).filter(d => d.installation !== installation && d.token !== token)
  if (token) {
    if (next.length >= 32) return Response.json({ error: 'Too many devices' }, { status: 409 })
    next.push({ installation, token, registration: crypto.randomUUID() })
  }
  ctx.storage.kv.put('apns', next)
  return new Response(null, { status: 204 })
}

export async function notifyCompletion(ctx: DurableObjectState, env: NotificationEnv, threadId: string): Promise<'ok' | 'failed' | 'partial' | 'skipped'> {
  if (!devices(ctx).length || !env.APNS_TOPIC) return 'skipped'
  const jwt = await providerToken(env).catch(() => null)
  if (jwt === null) return 'failed'
  if (!jwt) return 'skipped'
  const host = env.APNS_SANDBOX === '1' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com'
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(threadId))
  const collapse = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  const headers = {
    authorization: `bearer ${jwt}`, 'apns-topic': env.APNS_TOPIC, 'apns-push-type': 'alert',
    'apns-collapse-id': collapse, 'content-type': 'application/json',
  }
  const body = JSON.stringify({ aps: { alert: { title: 'Relay', body: 'A task is complete.' }, sound: 'default' } })
  const results = await Promise.allSettled(devices(ctx).map(async device => {
    const response = await fetch(`https://${host}/3/device/${device.token}`, {
      method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 410 || (response.status === 400 &&
        (await response.json<{ reason?: string }>()).reason === 'BadDeviceToken')) {
      // A newer registration may have arrived while the push was in flight.
      ctx.storage.kv.put('apns', devices(ctx).filter(d => d.registration !== device.registration))
    }
    return response.ok
  }))
  if (!results.length) return 'skipped'
  const accepted = results.filter(result => result.status === 'fulfilled' && result.value).length
  if (!accepted) return 'failed'
  return accepted === results.length ? 'ok' : 'partial'
}
