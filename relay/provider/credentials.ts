import { DurableObject } from 'cloudflare:workers'

export interface ProviderEnv {
  CREDENTIALS?: DurableObjectNamespace<RelayCredentials>
  RELAY_FIXTURES?: string
  EXECUTOR_TOKEN?: string
}

const redirect = 'http://127.0.0.1:1455/auth/callback'
const resource = 'https://api.openai.com/v1'
const direct = 'chatgpt.tokens.use.direct'
type Pending = { state: string; verifier: string; expires: number }
type Grant = { clientId: string; access: string; refresh: string; expires: number }

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

async function exchange(clientId: string, fields: Record<string, string>): Promise<Grant> {
  const response = await fetch('https://auth.openai.com/api/accounts/oauth/token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { accept: 'application/json' },
    body: new URLSearchParams({ client_id: clientId, resource, ...fields }),
  })
  if (!response.ok) throw new Error('ChatGPT authorization failed')
  const t = await response.json<Record<string, unknown>>()
  if (typeof t.scope !== 'string' || !t.scope.split(/\s+/).includes(direct) ||
      typeof t.access_token !== 'string' || !t.access_token.trim() ||
      typeof t.refresh_token !== 'string' || !t.refresh_token.trim() ||
      typeof t.expires_in !== 'number' || !Number.isFinite(t.expires_in) || t.expires_in <= 0 ||
      (fields.code && (typeof t.id_token !== 'string' || !t.id_token.trim()))) {
    throw new Error('Missing ChatGPT subscription grant')
  }
  return { clientId, access: t.access_token, refresh: t.refresh_token, expires: Date.now() + t.expires_in * 1000 }
}

// A single object owns all rotations, including concurrent runs on different Workers.
export class RelayCredentials extends DurableObject {
  async accessToken() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const grant = await this.ctx.storage.get<Grant>('grant')
      if (!grant) return null
      if (grant.expires > Date.now() + 180000) return grant.access
      const next = await exchange(grant.clientId, {
        grant_type: 'refresh_token', refresh_token: grant.refresh,
      }).catch(() => null)
      if (!next) return null
      await this.ctx.storage.put('grant', next)
      return next.access
    })
  }

  async fetch(request: Request) {
    const route = `${request.method} ${new URL(request.url).pathname}`
    const storage = this.ctx.storage
    const reply = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
    if (route === 'GET /api/credential') {
      const grant = await storage.get<Grant>('grant')
      return reply({ connected: !!grant, expires: grant?.expires })
    }
    if (route === 'DELETE /api/credential') {
      await storage.delete(['grant', 'pending'])
      return reply({ connected: false })
    }
    if (route === 'POST /api/credential/login') {
      const device = await storage.get<string>('device') ?? crypto.randomUUID()
      const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
      const state = crypto.randomUUID()
      const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
      const url = new URL('https://auth.openai.com/api/accounts/authorize')
      url.search = new URLSearchParams({
        client_id: 'dynamic_agent_client', agent_name_hint: 'Relay', ext_agent_host_id: `urn:uuid:${device}`,
        response_type: 'code', redirect_uri: redirect, resource, scope: `openid profile email offline_access resource.invoke ${direct}`,
        state, nonce: crypto.randomUUID(), code_challenge: base64url(new Uint8Array(challenge)), code_challenge_method: 'S256',
      }).toString()
      await storage.put({ device, pending: { state, verifier, expires: Date.now() + 600000 } })
      return reply({ url: url.href })
    }
    if (route === 'POST /api/credential/callback') {
      const body = await request.json<{ url?: string }>().catch(() => null)
      const url = typeof body?.url === 'string' ? URL.parse(body.url) : null
      const code = url?.searchParams.get('code')
      const clientId = url?.searchParams.get('client_id')?.trim()
      return this.ctx.blockConcurrencyWhile(async () => {
        const pending = await storage.get<Pending>('pending')
        if (!pending || pending.expires <= Date.now() || !url || url.origin + url.pathname !== redirect ||
            !code || !clientId || url.searchParams.get('state') !== pending.state || url.searchParams.has('error')) {
          return reply({ error: 'Invalid ChatGPT callback' }, 400)
        }
        await storage.delete('pending')
        const grant = await exchange(clientId, {
          grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: redirect,
        }).catch(() => null)
        if (!grant) return reply({ error: 'ChatGPT authorization failed' }, 502)
        await storage.put('grant', grant)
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
