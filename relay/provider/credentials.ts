import { DurableObject } from 'cloudflare:workers'
import { createRemoteJWKSet, jwtVerify } from 'jose'

export interface ProviderEnv {
  CREDENTIALS?: DurableObjectNamespace<RelayCredentials>
  RELAY_FIXTURES?: string
  EXECUTOR_TOKEN?: string
}

const redirect = 'http://127.0.0.1:1455/auth/callback'
const resource = 'https://api.openai.com/v1'
const issuer = 'https://auth.openai.com'
const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { cooldownDuration: 0 })
class KeysUnavailable extends Error {}
const dynamic = 'dynamic_agent_client'
const planScopes = ['offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']
const terminal = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused'])
type Registration = { clientId: string; subject: string }
type SavedClient = { clientId: string; subject?: string }
type Pending = { state: string; nonce: string; verifier: string; expires: number; registration?: SavedClient }
type Grant = Registration & { access: string; refresh: string; expires: number; nonce: string; scopes: string[] }
export type Session = { grant: Grant; verification?: { token: unknown; received: Date }; refreshing?: Promise<string | null> }
type KeyProvider = 'zen' | 'anthropic'

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

async function revoke(grant: Grant) {
  // Pinned to the issuer's advertised revocation_endpoint. Never follow redirects with a token.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 300))
    try {
      const response = await fetch(`${issuer}/api/accounts/oauth/revoke`, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(4000),
        body: new URLSearchParams({ client_id: grant.clientId, token: grant.refresh, token_type_hint: 'refresh_token' }),
      })
      if (response.status < 500) return response.status === 200
    } catch { /* A network failure leaves remote sign-out unconfirmed. */ }
  }
  return false
}

async function exchange(clientId: string, fields: Record<string, string>) {
  const response = await fetch(`${issuer}/api/accounts/oauth/token`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { accept: 'application/json' },
    body: new URLSearchParams({ client_id: clientId, resource, ...fields }),
  })
  const t = await response.json<Record<string, unknown>>()
  if (response.status === 400 || response.status === 401) {
    const code = typeof t.error === 'string' ? t.error : (t.error as { code?: string })?.code ?? t.code
    if (typeof code === 'string' && terminal.has(code)) return null
  }
  if (response.status !== 200) throw new Error('ChatGPT authorization failed')
  return t
}

async function identity(token: unknown, clientId: string, nonce: string, expected?: string, refreshedAt?: Date) {
  if (typeof token !== 'string') throw new Error('Missing ID token')
  const { payload } = await jwtVerify(token, async (header, jwt) => {
    if (typeof header.kid !== 'string' || !header.kid.trim()) throw new Error('Invalid ChatGPT identity')
    try {
      return await jwks(header, jwt)
    } catch {
      throw new KeysUnavailable()
    }
  }, {
    algorithms: ['RS256'], issuer, audience: clientId, requiredClaims: ['sub', 'exp', 'iat'], clockTolerance: 5,
    currentDate: refreshedAt,
  })
  if (typeof payload.sub !== 'string' || !payload.sub.trim() ||
      (expected !== undefined && payload.sub !== expected) ||
      ((!refreshedAt || payload.nonce !== undefined) && payload.nonce !== nonce) ||
      ((Array.isArray(payload.aud) && payload.aud.length > 1 || payload.azp !== undefined) && payload.azp !== clientId)) {
    throw new Error('Invalid ChatGPT identity')
  }
  return payload.sub
}

function subscription(t: Record<string, unknown>, registration: Registration, nonce: string, prior?: string[]): Grant | null {
  const scopes = t.scope === undefined && prior ? prior : typeof t.scope === 'string' ? t.scope.split(/\s+/) : []
  if (!scopes.includes('openid') || !planScopes.every(scope => scopes.includes(scope)) ||
      typeof t.token_type !== 'string' || t.token_type.toLowerCase() !== 'bearer' ||
      typeof t.access_token !== 'string' || !t.access_token.trim() ||
      typeof t.refresh_token !== 'string' || !t.refresh_token.trim() ||
      typeof t.expires_in !== 'number' || !Number.isSafeInteger(t.expires_in) || t.expires_in <= 0) return null
  return { ...registration, nonce, scopes, access: t.access_token, refresh: t.refresh_token, expires: Date.now() + t.expires_in * 1000 }
}

// A single object owns all rotations, including concurrent runs on different Workers.
export class RelayCredentials extends DurableObject {
  // The deployed class has no token storage path. Only the standalone local host overrides this.
  protected session?: Session
  protected readonly local: boolean = false

  protected save(session?: Session) {
    this.session = session
  }

  constructor(ctx: DurableObjectState, env: ProviderEnv) {
    super(ctx, env)
    // Older grants have an issued client ID but no verified identity. Require a fresh sign-in.
    ctx.blockConcurrencyWhile(async () => {
      const legacy = await ctx.storage.get<{ clientId: string }>('grant')
      if (!legacy) return
      if (legacy.clientId && legacy.clientId !== dynamic && !await ctx.storage.get('registration')) {
        await ctx.storage.put('registration', { clientId: legacy.clientId })
      }
      await ctx.storage.delete('grant')
    })
  }

  async apiKey(provider: KeyProvider): Promise<string | null> {
    return this.ctx.storage.kv.get<string>(`key:${provider}`) ?? null
  }

  async rejectKey(provider: KeyProvider, key: string) {
    const kv = this.ctx.storage.kv
    if (kv.get(`key:${provider}`) === key) kv.delete(`key:${provider}`)
  }

  async accessToken() {
    const session = this.session
    if (!session) return null
    if (!session.verification && session.grant.expires > Date.now() + 180000) return session.grant.access
    return session.refreshing ??= this.refresh(session).finally(() => { session.refreshing = undefined })
  }

  private async refresh(session: Session) {
    if (!session.verification) {
      const { grant } = session
      let t
      try {
        t = await exchange(grant.clientId, { grant_type: 'refresh_token', refresh_token: grant.refresh })
      } catch {
        // A transport failure isn't revocation. Keep the refresh token for the next request.
        return null
      }
      if (this.session !== session) return null
      const next = t && subscription(t, grant, grant.nonce, grant.scopes)
      if (!next) {
        this.save()
        return null
      }
      // Rotation consumed the old token. Retry only verification during a key outage.
      session.grant = next
      if (t?.id_token !== undefined) session.verification = { token: t.id_token, received: new Date() }
      this.save(session)
    }
    const { grant, verification } = session
    if (verification) {
      try {
        await identity(verification.token, grant.clientId, grant.nonce, grant.subject, verification.received)
      } catch (error) {
        if (!(error instanceof KeysUnavailable) && this.session === session) this.save()
        return null
      }
      if (this.session !== session) return null
      session.verification = undefined
      this.save(session)
    }
    return this.session === session && grant.expires > Date.now() ? grant.access : null
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    const route = `${request.method} ${path}`
    const storage = this.ctx.storage
    const reply = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
    const provider = path === '/api/credential/zen' ? 'zen' : path === '/api/credential/anthropic' ? 'anthropic' : null
    if (provider) {
      if (request.method === 'DELETE') {
        storage.kv.delete(`key:${provider}`)
      } else if (request.method === 'POST') {
        const bytes = new Uint8Array(4096)
        let size = 0
        let key: unknown
        try {
          for await (const chunk of request.body ?? []) {
            if (size + chunk.length > bytes.length) return reply({ error: 'Request too large' }, 413)
            bytes.set(chunk, size)
            size += chunk.length
          }
          const body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)))
          if (Object.keys(body).length === 1) key = body.key
        } catch {
          return reply({ error: 'Invalid API key' }, 400)
        }
        if (typeof key !== 'string' || !/^[!-~]{1,1024}$/.test(key)) return reply({ error: 'Invalid API key' }, 400)
        storage.kv.put(`key:${provider}`, key)
      } else return new Response(null, { status: 404 })
    }
    if (route === 'GET /api/credential' || provider) {
      const grant = this.session?.grant
      return reply({ connected: !!grant, expires: grant?.expires, local: this.local,
        zen: !!storage.kv.get('key:zen'), anthropic: !!storage.kv.get('key:anthropic') })
    }
    if (route === 'DELETE /api/credential') {
      const session = this.session
      const rotating = !!session?.refreshing
      this.save()
      await storage.delete('pending')
      const revoked = session ? await revoke(session.grant) : false
      return reply({ connected: false, revoked: revoked && !rotating })
    }
    if (route === 'POST /api/credential/login') {
      const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
      const state = crypto.randomUUID()
      const nonce = crypto.randomUUID()
      const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
      const device = await storage.get<string>('device') ?? crypto.randomUUID()
      const registration = await storage.get<SavedClient>('registration')
      const url = new URL(`${issuer}/api/accounts/authorize`)
      url.search = new URLSearchParams({
        client_id: registration?.clientId ?? dynamic, ext_agent_host_id: `urn:uuid:${device}`,
        response_type: 'code', redirect_uri: redirect, resource, scope: `openid profile email ${planScopes.join(' ')}`,
        state, nonce, code_challenge: base64url(new Uint8Array(challenge)), code_challenge_method: 'S256',
      }).toString()
      if (!registration) url.searchParams.set('agent_name_hint', 'Relay')
      await storage.put({ device, pending: { state, nonce, verifier, registration, expires: Date.now() + 600000 } })
      return reply({ url: url.href })
    }
    if (route === 'POST /api/credential/callback') {
      const body = await request.json<{ url?: string }>().catch(() => null)
      const raw = body?.url
      const params = typeof raw === 'string' && raw.startsWith(`${redirect}?`) && !raw.includes('#')
        ? URL.parse(raw)?.searchParams : null
      return this.ctx.blockConcurrencyWhile(async () => {
        const pending = await storage.get<Pending>('pending')
        if (!pending?.nonce || pending.expires <= Date.now() || !params || params.getAll('state').length !== 1 ||
            params.get('state') !== pending.state) {
          return reply({ error: 'Invalid ChatGPT callback' }, 400)
        }
        await storage.delete('pending')
        const code = params.get('code')
        const clientId = params.get('client_id') ?? pending.registration?.clientId
        if (params.has('error') || !code?.trim() || params.getAll('code').length !== 1 || params.getAll('client_id').length > 1 ||
            !clientId || /\s/.test(clientId) || clientId === dynamic || (pending.registration && clientId !== pending.registration.clientId)) {
          return reply({ error: 'Invalid ChatGPT callback' }, 400)
        }
        try {
          const t = await exchange(clientId, {
            grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: redirect,
          })
          if (!t) return reply({ error: 'ChatGPT authorization failed' }, 502)
          const subject = await identity(t.id_token, clientId, pending.nonce, pending.registration?.subject)
          const registration = { clientId, subject }
          await storage.put('registration', registration)
          const grant = subscription(t, registration, pending.nonce)
          this.save(grant ? { grant } : undefined)
          if (!grant) return reply({ error: 'Missing ChatGPT subscription grant' }, 502)
        } catch {
          return reply({ error: 'ChatGPT authorization failed' }, 502)
        }
        return reply({ connected: true })
      })
    }
    return new Response(null, { status: 404 })
  }
}

export function credentialRequest(request: Request, env: ProviderEnv) {
  if (!env.CREDENTIALS || env.RELAY_FIXTURES === '1') return Response.json({ connected: false }, { status: 503 })
  return env.CREDENTIALS.getByName('chatgpt').fetch(request)
}
