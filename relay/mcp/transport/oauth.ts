import type { Auth, Target } from '../types'
import { accept, endpoint, read, send } from './http'
import { initialize, object } from './protocol'

type Client = { resource: string; clientId: string; tokenUrl: string }
type Pending = Client & {
  issuer: string; requireIssuer: boolean; redirectUri: string; state: string; verifier: string; expires: number
}
type Grant = Client & { access: string; refresh?: string; expires?: number }

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

async function discover(urls: string[]) {
  for (const url of new Set(urls)) {
    const response = await send(endpoint(url), { headers: { accept: 'application/json' } })
    if (response.ok) return read(response)
    await response.body?.cancel()
    if (response.status !== 404 && response.status !== 405) break
  }
  throw new Error('OAuth discovery failed')
}

export async function begin(target: Target, redirectUri: string) {
  if (target.type !== 'http' || target.auth.type !== 'oauth') throw new Error('Expected OAuth connection')
  const server = endpoint(target.url)
  const redirect = URL.parse(redirectUri)
  if (!redirect || redirect.origin + '/mcp-callback' !== redirectUri || (redirect.protocol !== 'https:' &&
      !(redirect.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname)))) {
    throw new Error('Invalid OAuth redirect URI')
  }
  const probe = await send(server, {
    method: 'POST', headers: { accept, 'content-type': 'application/json' }, body: JSON.stringify(initialize),
  })
  const challenge = probe.status === 401 ? probe.headers.get('www-authenticate') ?? '' : ''
  await probe.body?.cancel()
  const hint = challenge.match(/\bresource_metadata\s*=\s*"([^"]+)"/i)?.[1]
  const root = `${server.origin}/.well-known/oauth-protected-resource`
  const metadata = await discover(hint ? [hint] : [root + (server.pathname === '/' ? '' : server.pathname), root])
  const resource = endpoint(metadata.resource)
  if (resource.origin !== server.origin || (resource.pathname !== server.pathname && resource.pathname !== '/') ||
      (resource.search && resource.search !== server.search) || !Array.isArray(metadata.authorization_servers)) {
    throw new Error('OAuth resource mismatch')
  }
  const issuer = metadata.authorization_servers[0]
  const authority = endpoint(issuer)
  if (authority.search) throw new Error('Invalid OAuth issuer')
  const path = authority.pathname.replace(/\/$/, '')
  const config = await discover([
    `${authority.origin}/.well-known/oauth-authorization-server${path}`,
    `${authority.origin}/.well-known/openid-configuration${path}`,
    `${authority.origin}${path}/.well-known/openid-configuration`,
  ])
  if (config.issuer !== issuer || !Array.isArray(config.code_challenge_methods_supported) ||
      !config.code_challenge_methods_supported.includes('S256')) throw new Error('Invalid OAuth issuer or missing S256')
  const authorize = endpoint(config.authorization_endpoint)
  const tokenUrl = endpoint(config.token_endpoint).href
  let clientId = target.auth.clientId?.trim()
  if (!clientId) {
    if (!config.registration_endpoint) throw new Error('Supply a registered OAuth client ID')
    const response = await send(endpoint(config.registration_endpoint), {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_name: 'Relay', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    })
    const registration = response.ok && await read(response)
    if (!registration || typeof registration.client_id !== 'string' || !registration.client_id.trim() ||
        (registration.token_endpoint_auth_method && registration.token_endpoint_auth_method !== 'none')) {
      throw new Error('OAuth public client registration failed')
    }
    clientId = registration.client_id
  }
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  const pending: Pending = {
    clientId, resource: server.href, tokenUrl, issuer, requireIssuer: config.authorization_response_iss_parameter_supported === true,
    redirectUri, verifier, state: crypto.randomUUID(), expires: Date.now() + 600000,
  }
  const scope = challenge.match(/\bscope\s*=\s*"([^"]+)"/i)?.[1] ??
    (Array.isArray(metadata.scopes_supported) ? metadata.scopes_supported.join(' ') : '')
  for (const [name, value] of Object.entries({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state: pending.state,
    code_challenge: base64url(new Uint8Array(hash)), code_challenge_method: 'S256', resource: server.href,
  })) authorize.searchParams.set(name, value)
  if (scope) authorize.searchParams.set('scope', scope)
  return { authorizeUrl: authorize.href, pending }
}

async function exchange({ clientId, resource, tokenUrl }: Client, params: Record<string, string>): Promise<Grant> {
  const response = await send(endpoint(tokenUrl), {
    method: 'POST', headers: { accept: 'application/json' },
    body: new URLSearchParams({ client_id: clientId, resource, ...params }),
  })
  const token = response.ok && await read(response)
  if (!token || typeof token.access_token !== 'string' || !/^[-a-zA-Z0-9._~+/]+=*$/.test(token.access_token) ||
      typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer' ||
      (token.refresh_token !== undefined && (typeof token.refresh_token !== 'string' || !token.refresh_token)) ||
      (token.expires_in !== undefined && (typeof token.expires_in !== 'number' || token.expires_in <= 0 || !Number.isFinite(token.expires_in)))) {
    throw new Error('OAuth token exchange failed')
  }
  return { clientId, resource, tokenUrl, access: token.access_token,
    refresh: token.refresh_token ?? params.refresh_token,
    expires: token.expires_in === undefined ? undefined : Date.now() + token.expires_in * 1000 }
}

// The manager consumes this private, single-use pending record before exchanging the code.
export async function complete(value: unknown, callbackUrl: string): Promise<Target> {
  const pending = value as Pending
  const url = URL.parse(callbackUrl)
  const params = url?.searchParams
  const code = params?.get('code')
  if (!object(value) || !url || url.username || url.password || url.hash || url.origin + url.pathname !== pending.redirectUri ||
      !params || params.has('error') || !code || params.getAll('code').length !== 1 || !pending.state ||
      params.getAll('state').length !== 1 || params.get('state') !== pending.state || !(pending.expires > Date.now()) ||
      params.getAll('iss').length > 1 || ((pending.requireIssuer || params.has('iss')) && params.get('iss') !== pending.issuer)) {
    throw new Error('Invalid OAuth callback')
  }
  const grant = await exchange(pending, {
    grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri, code_verifier: pending.verifier,
  })
  const auth = { type: 'oauth' as const, clientId: pending.clientId, grant }
  return { type: 'http', url: pending.resource, auth }
}

export async function credentials(auth: Extract<Auth, { type: 'oauth' }> & { grant?: Grant }, url: URL) {
  const grant = auth.grant
  if (!grant || grant.resource !== url.href || grant.clientId !== auth.clientId) throw new Error('Reconnect MCP OAuth')
  if (grant.expires !== undefined && grant.expires <= Date.now() + 30000) {
    if (!grant.refresh) {
      if (grant.expires <= Date.now()) throw new Error('Reconnect MCP OAuth')
    } else {
      auth.grant = await exchange(grant, { grant_type: 'refresh_token', refresh_token: grant.refresh })
      return auth.grant
    }
  }
  return grant
}
