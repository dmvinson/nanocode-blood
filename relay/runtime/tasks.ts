import { DurableObject } from 'cloudflare:workers'
import type { Command, OwnerState, ProviderInput, State } from '../contract'
import type { Args, McpCommand } from '../mcp/types'
import { Manager } from '../mcp/manager/index'
import { transport } from '../mcp/index'
import { servers } from '../mcp/stdio/index'
import { applyCommand, contextFor, initialState, plugins } from '../plugins/index'
import { readExecutor, providerFor } from '../provider/index'
import type { Env } from './index'
import kernel from './dist/kernel.wasm'

type Task = State['runs'][number]
type Assignment = { id: string; attempt: string; messageId: string }
type Output = { text: string; pack: boolean; failed: boolean }
const statuses: Task['status'][] = ['queued', 'running', 'completed', 'cancelled', 'failed']
const events = ['submit', 'start', 'cancel', 'reassign', 'progress', 'complete', 'fail'] as const
const transition = new WebAssembly.Instance(kernel).exports.relay_transition as
  (status: number, event: number, current: number) => number

function next(task: Task | undefined, event: typeof events[number], current = true) {
  return statuses[transition(task ? statuses.indexOf(task.status) : -1, events.indexOf(event), Number(current))]
}

export class Workspace extends DurableObject<Env> {
  private mcp = new Manager(this.ctx, transport(this.env), {
    fixtures: this.env.RELAY_FIXTURES === '1', servers: servers(this.env),
    changed: () => this.save(this.state()),
  })

  private ownerView(state: State) {
    return Response.json({ ...state, mcp: this.mcp.snapshot() } satisfies OwnerState,
      { headers: { 'cache-control': 'no-store' } })
  }

  // SQLite's synchronous KV API keeps each read/modify/write in one input gate.
  private state(): State {
    return this.ctx.storage.kv.get<State>('state') ?? initialState(this.env.RELAY_FIXTURES === '1')
  }

  override webSocketClose(socket: WebSocket) {
    socket.close(1000)
  }

  private save(state: State) {
    state.revision++
    this.ctx.storage.kv.put('state', state)
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.send(JSON.stringify({ revision: state.revision })) } catch { /* disconnected */ }
    }
  }

  override async fetch(request: Request) {
    const url = new URL(request.url)
    const error = (status: number, error: string) => Response.json({ error }, { status })
    if (url.pathname === '/api/events') {
      if (request.headers.get('Upgrade') !== 'websocket') return error(426, 'Expected WebSocket')
      const [client, server] = Object.values(new WebSocketPair())
      this.ctx.acceptWebSocket(server)
      server.send(JSON.stringify({ revision: this.state().revision }))
      return new Response(null, { status: 101, webSocket: client })
    }
    if (url.pathname === '/api/mcp') {
      const command = await request.json<McpCommand>().catch(() => null)
      if (!command || typeof command.type !== 'string') return error(400, 'Invalid command')
      const bots = this.state().bots.map(b => b.id)
      try {
        const reply = await this.mcp.execute(command, bots, url.origin + '/mcp-callback')
        return Response.json(reply, { headers: { 'cache-control': 'no-store' } })
      } catch (e) {
        return error(400, e instanceof Error ? e.message : 'Connection failed')
      }
    }
    if (request.method === 'GET') {
      const state = this.state()
      return url.searchParams.get('since') === String(state.revision)
        ? new Response(null, { status: 204 }) : this.ownerView(state)
    }
    const cmd = await request.json<Command>().catch(() => null)
    if (!cmd || !plugins.some(plugin => plugin.commands.includes(cmd.type))) return error(400, 'Invalid command')
    let state = this.state()
    let dispatch = false
    let stop: string | undefined
    switch (cmd.type) {
      case 'message.send': {
        const { threadId, botId, text } = cmd
        const thread = state.threads.find(t => t.id === threadId)
        if (!thread?.botIds.includes(botId) || typeof text !== 'string' || !text.trim() || text.length > 16000) {
          return error(400, 'Invalid message or recipient')
        }
        const id = crypto.randomUUID()
        const messageId = crypto.randomUUID()
        state.messages.push({ id: messageId, threadId, author: 'user', text })
        state.runs.push({ id, threadId, botId, text: '', status: next(undefined, 'submit') })
        this.ctx.storage.kv.put(id, { id, messageId, attempt: crypto.randomUUID() })
        dispatch = true
        break
      }
      case 'run.cancel':
      case 'run.reassign': {
        const task = state.runs.find(r => r.id === cmd.runId)
        if (!task) return error(404, 'Unknown run')
        const status = next(task, cmd.type === 'run.cancel' ? 'cancel' : 'reassign')
        if (!status) return error(409, 'Run already finished')
        const assignment = this.ctx.storage.kv.get<Assignment>(task.id)!
        stop = assignment.attempt
        if (cmd.type === 'run.reassign') {
          if (!state.bots.some(b => b.id === cmd.botId)) return error(400, 'Unknown bot')
          task.botId = cmd.botId
          this.ctx.storage.kv.put(task.id, { ...assignment, attempt: crypto.randomUUID() })
          dispatch = true
        }
        task.status = status
        task.text = ''
        break
      }
      case 'executor.read': {
        const thread = state.threads.find(t => t.id === cmd.threadId)
        if (!thread || thread.botIds.length !== 1 || thread.id !== thread.botIds[0]) {
          return error(403, 'Select a private conversation')
        }
        const text = await readExecutor(this.env).catch(() => null)
        if (!text) return error(502, 'Executor read unavailable')
        state = this.state() // Do not overwrite commands received during the read.
        state.messages.push({ id: crypto.randomUUID(), author: thread.id, threadId: thread.id, text })
        break
      }
      default:
        try { applyCommand(state, cmd) } catch (e) {
          return error(400, e instanceof Error ? e.message : 'Invalid operation')
        }
        if (cmd.type === 'memory.share' || cmd.type === 'memory.revoke') {
          const fact = state.memories.find(m => m.id === cmd.memoryId)!
          const source = state.bots.find(b => b.id === fact.botId)!
          // History survives revocation, so record the handoff without copying the fact.
          const text = cmd.type === 'memory.share'
            ? `I can now use a memory from ${source.name} in this conversation.`
            : `You revoked access to a memory from ${source.name}.`
          state.messages.push({ id: crypto.randomUUID(), threadId: cmd.botId, author: cmd.botId, text })
        }
    }
    this.save(state)
    if (dispatch) await this.ctx.storage.setAlarm(Date.now())
    if (stop) this.ctx.waitUntil(this.env.RUNS.getByName(stop).cancel())
    return this.ownerView(state)
  }

  override async alarm() {
    const queued = this.state().runs.filter(r => r.status === 'queued')
      .map(r => this.ctx.storage.kv.get<Assignment>(r.id)!)
    if (!queued.length) return
    // Keep retrying dispatch until a Run claims its assignment, even if the
    // first delivery or the response to it is lost.
    await this.ctx.storage.setAlarm(Date.now() + 5000)
    await Promise.allSettled(queued.map(a => this.env.RUNS.getByName(a.attempt).enqueue(a)))
  }

  private advance(state: State, a: Assignment, event: typeof events[number]) {
    const task = state.runs.find(r => r.id === a.id)
    const current = this.ctx.storage.kv.get<Assignment>(a.id)?.attempt === a.attempt
    const status = next(task, event, current)
    if (!task || !status) return
    task.status = status
    return task
  }

  claim(a: Assignment): ProviderInput | null {
    const state = this.state()
    const task = this.advance(state, a, 'start')
    if (!task) return null
    const origin = state.messages.findIndex(m => m.id === a.messageId)
    const prompt = state.messages[origin].text
    // Reassignment grants the originating prompt only, never the original DM.
    const thread = state.threads.find(t => t.id === task.threadId)!
    const context: string[] = []
    if (thread.botIds.includes(task.botId)) {
      context.push(...contextFor(state, task.threadId, task.botId))
      const history = state.messages.slice(0, origin).filter(m => m.threadId === task.threadId)
      context.push(...history.slice(-20).map(m => `${m.author}: ${m.text}`))
    }
    task.text = ''
    this.save(state)
    const bot = state.bots.find(b => b.id === task.botId)!
    // A bot's grants are private to its own DM. Group membership isn't a tool grant.
    const tools = task.threadId === bot.id ? this.mcp.snapshot().connections.flatMap(c =>
      c.tools.filter(t => c.grants.some(g => g.botId === bot.id && g.tool === t.name))
        .map(t => ({ ...t, connectionId: c.id, connection: c.name }))) : []
    return { bot: bot.name, prompt, context, tools }
  }

  async invoke(a: Assignment, connectionId: string, tool: string, args: Args) {
    const state = this.state()
    const task = this.advance(state, a, 'progress')
    if (!task || task.threadId !== task.botId) throw new Error('Inactive assignment')
    const { request } = await this.mcp.execute({ type: 'call', connectionId, botId: task.botId, tool, args },
      state.bots.map(b => b.id), '', a.attempt + ':0')
    if (!request) throw new Error('Missing tool response')
    return { status: request.status, result: request.result }
  }

  progress(a: Assignment, text: string) {
    const state = this.state()
    const task = this.advance(state, a, 'progress')
    if (!task) return false
    task.text = text
    this.save(state)
    return true
  }

  finish(a: Assignment, output: Output) {
    const state = this.state()
    const task = this.advance(state, a, output.failed ? 'fail' : 'complete')
    if (!task) return
    task.text = output.text
    if (!output.failed) {
      if (output.pack) applyCommand(state, { type: 'pack.create' })
      state.messages.push({ id: crypto.randomUUID(), threadId: task.threadId, author: task.botId,
        text: task.text, ...(output.pack ? { app: 'pack' as const } : {}) })
    }
    this.save(state)
  }
}

export class Run extends DurableObject<Env> {
  private controller?: AbortController

  async enqueue(a: Assignment) {
    if (this.ctx.storage.kv.get('assignment')) return
    this.ctx.storage.kv.put('assignment', a)
    await this.ctx.storage.setAlarm(Date.now())
  }

  async cancel() {
    this.controller?.abort()
    await this.ctx.storage.deleteAlarm()
  }

  override async alarm() {
    const { storage } = this.ctx
    const a = storage.kv.get<Assignment>('assignment')!
    const workspace = this.env.WORKSPACES.getByName('owner')
    // One active alarm per object. Arm the recovery tick before leaving the
    // object; retry publication from the checkpoint without rerunning tools.
    await storage.setAlarm(Date.now() + 15000)
    let output = storage.kv.get<Output>('output')
    if (!output) {
      this.controller = new AbortController()
      const input = await workspace.claim(a)
      if (!input) return storage.deleteAlarm()
      output = { text: '', pack: false, failed: false }
      let lastUpdate = 0
      try {
        const provider = providerFor(this.env)
        const stream = provider.stream(input, this.env, this.controller.signal,
          (target, args) => workspace.invoke(a, target.connectionId, target.name, args))
        for await (const event of stream) {
          if (!provider.events.includes(event.type)) throw new Error('Undeclared provider event')
          if (event.type === 'pack.create') output.pack = true
          else output.text += event.text
          if (Date.now() - lastUpdate >= 200) {
            if (!await workspace.progress(a, output.text)) return storage.deleteAlarm()
            lastUpdate = Date.now()
          }
        }
      } catch {
        output = { text: 'Could not finish the reply. Check provider sign-in and try again.', failed: true, pack: false }
      }
      storage.kv.put('output', output)
    }
    await workspace.finish(a, output)
    await storage.deleteAlarm()
  }
}
