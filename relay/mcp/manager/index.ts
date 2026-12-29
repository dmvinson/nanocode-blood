import { deepCompareStrict, Validator } from '@cfworker/json-schema'
import { policy, requestStates } from '../../runtime/policy.ts'
import type { Connection, McpCommand, McpReply, McpState, RequestRecord, Target, Tool, Transport } from '../types'

type Options = { fixtures: boolean; servers: string[]; changed: () => void }
type Pending = { name: string; pending: unknown }
const connections = 'mcp:connection:'
const requests = 'mcp:request:'
const targets = 'mcp:target:'
const events = ['ask', 'auto', 'approve', 'reject', 'revokeSetup', 'revoke', 'readFailed', 'complete'] as const

function next(r: RequestRecord, event: typeof events[number]) {
  return requestStates[policy.relay_approval(requestStates.indexOf(r.status), events.indexOf(event))]
}

function discover(tools: Tool[]): Tool[] {
  const names = new Set<string>()
  return tools.map(({ name, description, inputSchema, readOnly }) => {
    if (typeof name !== 'string' || !name.trim() || names.has(name) || inputSchema?.type !== 'object') {
      throw new Error('Invalid tool catalog')
    }
    names.add(name)
    new Validator(inputSchema, '2020-12')
    return { name, description: typeof description === 'string' ? description : '', inputSchema, readOnly: readOnly === true }
  })
}

// One manager per Workspace. Only list/call operations on the same connection
// queue behind each other; revocation never waits for remote I/O.
export class Manager {
  private readonly kv: SyncKvStorage
  private readonly transport: Transport
  private readonly options: Options
  private readonly queue = new Map<string, Promise<unknown>>()
  private readonly preparing = new Map<string, RequestRecord>()

  constructor(ctx: DurableObjectState, transport: Transport, options: Options) {
    this.kv = ctx.storage.kv
    this.transport = transport
    this.options = options
  }

  snapshot(): McpState {
    const { servers, fixtures } = this.options
    return {
      connections: Array.from(this.kv.list<Connection>({ prefix: connections }), ([, c]) => c),
      requests: Array.from(this.kv.list<RequestRecord>({ prefix: requests }), ([, r]) => r),
      servers: fixtures ? [] : servers, fixtures,
    }
  }

  private check(target: Target) {
    if (!target || (target.type === 'fixture') !== this.options.fixtures ||
        !['fixture', 'http', 'stdio'].includes(target.type) ||
        (target.type === 'stdio' && !this.options.servers.includes(target.server))) {
      throw new Error('Server unavailable in this workspace')
    }
  }

  private connection(id: string) {
    const connection = this.kv.get<Connection>(connections + id)
    if (!connection) throw new Error('Connection not found')
    return connection
  }

  invalidate(matches: (r: RequestRecord) => boolean) {
    for (const r of this.preparing.values()) if (matches(r)) r.status = next(r, 'revokeSetup') ?? r.status
    for (const [key, r] of this.kv.list<RequestRecord>({ prefix: requests })) {
      const status = next(r, 'revoke')
      if (status && matches(r)) this.kv.put(key, { ...r, status })
    }
  }

  private async connect(cmd: Extract<McpCommand, { type: 'connect' | 'oauth.callback' }>, redirectUri: string) {
    let name: string, target: Target
    if (cmd.type === 'connect') {
      if (typeof cmd.name !== 'string' || !cmd.name.trim()) throw new Error('Name required')
      name = cmd.name.trim()
      target = cmd.target
      this.check(target)
      if (target.type === 'http') {
        const auth = target.auth
        if (!auth || !['none', 'headers', 'bearer', 'oauth'].includes(auth.type)) throw new Error('Invalid authentication')
        if (auth.type === 'oauth') {
          // Owner input can specify a client ID but cannot inject a stored grant.
          const { authorizeUrl, pending } = await this.transport.begin({ type: 'http', url: target.url,
            auth: { type: 'oauth', clientId: auth.clientId } }, redirectUri)
          const state = (pending as { state: string }).state
          if (!state || typeof state !== 'string') throw new Error('Missing OAuth state')
          this.kv.put('mcp:oauth:' + state, { name, pending })
          return { authorizeUrl }
        }
      } else if (target.type === 'fixture') target = { type: 'fixture' }
      else target = { type: 'stdio', server: target.server }
    } else {
      const state = new URL(cmd.url).searchParams.get('state')
      const key = 'mcp:oauth:' + state
      const saved = this.kv.get<Pending>(key)
      if (!state || !saved || this.options.fixtures) throw new Error('Invalid authorization')
      this.kv.delete(key)
      name = saved.name
      target = await this.transport.complete(saved.pending, cmd.url)
      this.check(target)
    }
    const tools = discover(await this.transport.list(target))
    const id = crypto.randomUUID()
    const auth = target.type === 'http' ? target.auth.type : 'none'
    this.kv.put(targets + id, target)
    this.kv.put<Connection>(connections + id, { id, name, kind: target.type, auth, tools, grants: [] })
    this.options.changed()
    return {}
  }

  async execute(cmd: McpCommand, botIds: string[], redirectUri: string, invocationKey?: string,
    dependencies?: () => string[]): Promise<McpReply> {
    if (!cmd || typeof cmd.type !== 'string') throw new Error('Invalid MCP command')
    if (cmd.type === 'connect' || cmd.type === 'oauth.callback') {
      try { return await this.connect(cmd, redirectUri) } catch { throw new Error('Could not connect to MCP server') }
    }
    if (cmd.type === 'disconnect' || cmd.type === 'grant') {
      const c = this.connection(cmd.connectionId)
      if (cmd.type !== 'grant') {
        this.kv.delete(targets + c.id)
        this.kv.delete(connections + c.id)
        this.invalidate(r => r.connectionId === c.id)
      } else {
        const { botId, tool, mode } = cmd
        const spec = c.tools.find(t => t.name === tool)
        if (!botIds.includes(botId) || !spec || !['off', 'ask', 'auto'].includes(mode) ||
            (mode === 'auto' && !spec.readOnly)) throw new Error('Invalid tool permission')
        const matches = (g: { botId: string; tool: string }) => g.botId === botId && g.tool === tool
        if (c.grants.find(matches)?.mode === mode) return {}
        c.grants = c.grants.filter(g => !matches(g))
        if (mode !== 'off') c.grants.push({ botId, tool, mode })
        this.invalidate(r => r.connectionId === c.id && matches(r))
        this.kv.put(connections + c.id, c)
      }
      this.options.changed()
      return {}
    }
    if (cmd.type !== 'refresh' && cmd.type !== 'call' && cmd.type !== 'decide') throw new Error('Invalid MCP command')
    const id = cmd.type === 'decide' ? this.kv.get<RequestRecord>(requests + cmd.requestId)?.connectionId : cmd.connectionId
    if (typeof id !== 'string' || !id) throw new Error('Unknown connection or request')
    const previous = this.queue.get(id) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(async () => {
      const target = this.kv.get<Target>(targets + id)!
      this.check(target)
      try {
        if (cmd.type === 'call' || cmd.type === 'decide') {
          return await this.invoke(cmd, botIds, target, invocationKey, dependencies?.() ?? [])
        }
        let tools: Tool[]
        try { tools = discover(await this.transport.list(target)) } catch { throw new Error('Tool discovery failed') }
        const c = this.connection(id) // grants may have changed during discovery
        const unchanged = (name: string) => deepCompareStrict(tools.find(t => t.name === name), c.tools.find(t => t.name === name))
        c.grants = c.grants.filter(g => unchanged(g.tool))
        this.invalidate(r => r.connectionId === id && !unchanged(r.tool))
        c.tools = tools
        this.kv.put(connections + id, c)
        this.options.changed()
        return {}
      } finally {
        // OAuth rotation can succeed before a failed RPC. Never resurrect a disconnected server.
        if (this.kv.get(connections + id)) this.kv.put(targets + id, target)
      }
    })
    this.queue.set(id, work)
    try { return await work } finally { if (this.queue.get(id) === work) this.queue.delete(id) }
  }

  private async invoke(cmd: Extract<McpCommand, { type: 'call' | 'decide' }>, botIds: string[], target: Target,
    invocationKey: string | undefined, memoryIds: string[]): Promise<McpReply> {
    const key = invocationKey === undefined ? undefined : 'mcp:invocation:' + invocationKey
    let request: RequestRecord
    if (cmd.type === 'decide') {
      const saved = this.kv.get<RequestRecord>(requests + cmd.requestId)
      if (!saved || typeof cmd.approve !== 'boolean') throw new Error('Not a pending request')
      request = saved
    } else {
      const { connectionId, botId, tool, args } = cmd
      request = { id: crypto.randomUUID(), connectionId, botId, tool, args, memoryIds, status: 'pending' }
    }
    const { connectionId, botId, tool, args } = request
    const c = this.connection(connectionId)
    const grant = c.grants.find(g => g.botId === botId && g.tool === tool)
    const spec = c.tools.find(t => t.name === tool)
    const status = next(request, cmd.type === 'decide' ? cmd.approve ? 'approve' : 'reject' : grant?.mode ?? 'ask')
    if (!status) throw new Error('Not a pending request')
    if (!botIds.includes(botId) || !spec || !grant || (grant.mode === 'auto' && !spec.readOnly)) throw new Error('Tool access denied')
    if (key) {
      const prior = this.kv.get<string>(key)
      if (prior) {
        const saved = this.kv.get<RequestRecord>(requests + prior)!
        if (saved.connectionId !== connectionId || saved.tool !== tool || saved.botId !== botId ||
            saved.memoryIds?.some(id => !memoryIds.includes(id)) ||
            !deepCompareStrict(saved.args, args)) throw new Error('Invocation changed during recovery')
        return { request: saved }
      }
    }
    try {
      if (!new Validator(spec.inputSchema, '2020-12').validate(args).valid) throw new Error()
    } catch { throw new Error('Invalid tool arguments') }
    if (key) this.kv.put(key, request.id)
    request.status = status
    if (status === 'uncertain') {
      // DO output gates commit this marker before the network request leaves.
      // A crash must not turn either the approval or the invocation into a retry.
      this.kv.put(requests + request.id, request)
      this.options.changed()
      // HTTP setup can yield across a revoke and regrant. Keep the original
      // approval invalidated until the synchronous boundary before tools/call.
      if (target.type === 'http') this.preparing.set(connectionId, request)
      try {
        request.result = await this.transport.call(target, tool, args, () => {
          if (request.status === 'invalidated') throw new Error('Tool permission changed')
          this.preparing.delete(connectionId)
        })
        request.status = next(request, 'complete') ?? request.status
      } catch {
        if (spec.readOnly) request.status = next(request, 'readFailed') ?? request.status
      } finally {
        this.preparing.delete(connectionId)
      }
    }
    this.kv.put(requests + request.id, request)
    this.options.changed()
    return { request }
  }
}
