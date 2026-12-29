import { createRemoteJWKSet, jwtVerify } from 'jose'
import { credentialRequest, type ProviderEnv } from '../provider/index'
import type { Workspace, Run } from './tasks'
import type { StdioEnv } from '../mcp/stdio/index'
import type { NotificationEnv } from './notifications'

export { Workspace, Run } from './tasks'
export { RelayCredentials } from '../provider/index'

export interface Env extends ProviderEnv, StdioEnv, NotificationEnv {
  ASSETS: Fetcher
  WORKSPACES: DurableObjectNamespace<Workspace>
  RUNS: DurableObjectNamespace<Run>
  ACCESS_TEAM?: string
  ACCESS_AUD?: string
  OWNER_EMAIL?: string
  LOCAL_TOKEN?: string
}

let keys: ReturnType<typeof createRemoteJWKSet> | undefined

async function owner(request: Request, env: Env) {
  const { ACCESS_TEAM, ACCESS_AUD, OWNER_EMAIL, LOCAL_TOKEN } = env
  if (!ACCESS_TEAM && !ACCESS_AUD && !OWNER_EMAIL && LOCAL_TOKEN &&
      ['localhost', '127.0.0.1'].includes(new URL(request.url).hostname)) {
    return request.headers.get('Authorization') === `Bearer ${LOCAL_TOKEN}` ||
      request.headers.get('Cookie')?.split(/;\s*/).includes(`relay_local=${LOCAL_TOKEN}`)
  }
  const jwt = request.headers.get('Cf-Access-Jwt-Assertion')
  if (!jwt || !ACCESS_TEAM || !ACCESS_AUD || !OWNER_EMAIL || !/^[a-z0-9-]+$/.test(ACCESS_TEAM)) return false
  const issuer = `https://${ACCESS_TEAM}.cloudflareaccess.com`
  keys ??= createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer))
  try {
    const { payload } = await jwtVerify(jwt, keys, {
      issuer, audience: ACCESS_AUD, algorithms: ['RS256'], requiredClaims: ['exp', 'sub'],
    })
    return payload.email === OWNER_EMAIL
  } catch {
    return false
  }
}

export default {
  async fetch(request, env) {
    const { origin, pathname } = new URL(request.url)
    const reject = (status: number, error: string) => Response.json({ error }, { status })
    const started = Date.now()
    if (!await owner(request, env)) return reject(401, 'Owner sign-in required')
    const authMs = Date.now() - started
    if (pathname === '/mcp-callback' && request.method === 'GET') {
      const result = await env.WORKSPACES.getByName('owner').fetch(origin + '/api/mcp', {
        method: 'POST', body: JSON.stringify({ type: 'oauth.callback', url: request.url }),
      })
      if (!result.ok) return new Response('Could not connect. Return to Relay and restart sign-in.', {
        status: 400, headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
      })
      return new Response(null, { status: 303, headers: {
        location: '/#connections', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      } })
    }
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
    const method = request.method
    const source = request.headers.get('Origin')
    if (source && source !== origin) return reject(403, 'Cross-origin request')
    if (method === 'POST' && request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
      return reject(415, 'Expected application/json')
    }
    if (pathname === '/api/credential' || pathname.startsWith('/api/credential/')) {
      return credentialRequest(request, env)
    }
    if ((method === 'GET' && (pathname === '/api/state' || pathname === '/api/events' || pathname === '/api/diagnostics')) ||
        (method === 'POST' && (pathname === '/api/command' || pathname === '/api/mcp' || pathname === '/api/notifications'))) {
      if (pathname === '/api/command') {
        const forwarded = new Request(request)
        forwarded.headers.set('X-Relay-Auth-Ms', String(authMs))
        return env.WORKSPACES.getByName('owner').fetch(forwarded)
      }
      return env.WORKSPACES.getByName('owner').fetch(request)
    }
    return reject(404, 'Unknown endpoint')
  },
} satisfies ExportedHandler<Env>
