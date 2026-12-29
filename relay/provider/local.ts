// Entry point for standalone workerd on the subscriber's own machine only.
// Never import this module in the Cloudflare deployment.
import runtime, { type Env } from '../runtime/index'
import { RelayCredentials as Managed, type Session } from './credentials'
export { Workspace, Run } from '../runtime/index'

export class RelayCredentials extends Managed {
  protected override readonly local = true
  protected override session = this.ctx.storage.kv.get<Session>('local-session')

  protected override save(session?: Session) {
    const kv = this.ctx.storage.kv
    if (session) kv.put('local-session', { grant: session.grant, verification: session.verification })
    else kv.delete('local-session')
    super.save(session)
  }
}

export default {
  fetch(request: Request<unknown, IncomingRequestCfProperties>, env: Env & { WORKSPACE_ORIGIN: string }) {
    // TLS terminates at the private Access ingress. Never trust forwarded hosts.
    const url = new URL(request.url)
    url.protocol = 'https:'
    if (url.origin !== env.WORKSPACE_ORIGIN || !env.ACCESS_TEAM || !env.ACCESS_AUD || !env.OWNER_EMAIL) {
      return new Response(null, { status: 403 })
    }
    return runtime.fetch(new Request(url, request), env)
  },
}
