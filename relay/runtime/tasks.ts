import { DurableObject } from 'cloudflare:workers'
import type { Attachment, Command, OwnerState, ProviderInput, State } from '../contract'
import { toolOutput, type Args, type McpCommand } from '../mcp/types'
import { Manager } from '../mcp/manager/index'
import { transport } from '../mcp/index'
import { servers } from '../mcp/stdio/index'
import { applyCommand, botContext, demoLauncher, initialState, launcher, plugins } from '../plugins/index'
import { providerFor } from '../provider/index'
import type { Env } from './index'
import { Diagnostics } from './diagnostics'
import { notificationRequest, notifyCompletion } from './notifications'
import { historyFor, visibleTurns } from './history'
import { historyTools, retrieve } from './retrieval'
import { loadState, saveState } from './transcript'
import { policy, requestStates } from './policy.ts'
import { dispatchJson } from './blood'
import kernel from './dist/kernel.wasm'

type Task = State['runs'][number]
type Assignment = { id: string; attempt: string; messageId: string; ledger?: string; step?: number }
type RunReceipt = { runId: string; botId?: string }
type Receipt = RunReceipt | { type: 'pack.add' | 'expense.add'; label: string; cost?: number }
type RunPlan = { status: number; error: string } | { event: 'send' | 'retry'; replay: string; wake: boolean }
  | { event: 'send' | 'retry' | 'cancel' | 'reassign'; wake: boolean; stop: string; clearResume: boolean
      assignment: Assignment; receipt: RunReceipt | null
      patch: { status: 'queued' | 'cancelled'; text: ''; botId?: string; retryClientId?: string } }
type Checkpoint = { continuation: string; toolResult?: string }
type Output = { text: string; pack: boolean; items?: string[]; failed: boolean; code?: 'connect'
  timing?: { start: number; end: number; first?: number; lostProgress?: boolean; connect?: boolean }
  approval?: { requestId: string; continuation: string; step: number } }
const statuses: Task['status'][] = ['queued', 'running', 'completed', 'cancelled', 'failed', 'waiting']
const events = ['submit', 'start', 'cancel', 'reassign', 'progress', 'complete', 'fail', 'wait', 'resume', 'retry'] as const

function next(task: Task | undefined, event: typeof events[number], current = true) {
  return statuses[policy.relay_transition(task ? statuses.indexOf(task.status) : -1, events.indexOf(event), current)]
}

function validAttachment(file: Attachment) {
  const limit = 128 * 1024
  if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 255 ||
      !['image/jpeg', 'image/png', 'text/plain'].includes(file.type) ||
      typeof file.data !== 'string' || !file.data || file.data.length > Math.ceil(limit / 3) * 4) return false
  try {
    const data = atob(file.data)
    return data.length <= limit && btoa(data) === file.data
  } catch { return false }
}

export class Workspace extends DurableObject<Env> {
  private fixtures = this.env.RELAY_FIXTURES === '1'
  private launcher = this.fixtures ? demoLauncher : launcher
  private commands = new Set(plugins.filter(p => this.fixtures || p.id === 'messages' || p.id === 'memory').flatMap(p => p.commands))
  private diagnostics = new Diagnostics(this.ctx.storage.kv)
  private deciding = new Set<string>()
  private mcp = new Manager(this.ctx, transport(this.env), {
    fixtures: this.fixtures, servers: servers(this.env),
    changed: () => {
      const state = this.state()
      this.save(state)
      if (state.runs.some(r => r.status === 'waiting')) this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now()))
    },
  })

  private ownerView(state: State) {
    // Only the provider needs the file bytes. Clients render the filename.
    return Response.json({ ...state, approvals: this.fixtures ? state.approvals : [],
      launcher: this.launcher, mcp: this.mcp.snapshot() } satisfies OwnerState,
      { headers: { 'cache-control': 'no-store' } })
  }

  private checkedLauncher = false

  // SQLite's synchronous KV API keeps each read/modify/write in one input gate.
  private state(): State {
    const state = loadState(this.ctx.storage.kv) ?? initialState(this.fixtures)
    for (const run of state.runs) run.messageId ??= this.ctx.storage.kv.get<Assignment>(run.id)?.messageId
    // A deployment can change Apps without a chat write. Reuse the normal
    // revision and socket path so clients never have to order two clocks.
    if (!this.checkedLauncher) {
      const layout = JSON.stringify(this.launcher)
      if (this.ctx.storage.kv.get<string>('launcher') !== layout) {
        this.save(state)
        this.ctx.storage.kv.put('launcher', layout)
      }
      this.checkedLauncher = true
    }
    return state
  }

  override webSocketClose(socket: WebSocket) {
    socket.close(1000)
  }

  private save(state: State) {
    state.revision++
    saveState(this.ctx.storage.kv, state)
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.send(JSON.stringify({ revision: state.revision })) } catch { /* disconnected */ }
    }
  }

  override async fetch(request: Request) {
    const url = new URL(request.url)
    const started = Date.now()
    if (url.pathname === '/api/diagnostics') return this.diagnostics.response()
    const authenticated = (a: Assignment) => {
      if (request.headers.has('X-Relay-Auth-Ms'))
        this.diagnostics.record('auth', 'ok', a, Number(request.headers.get('X-Relay-Auth-Ms')), started)
    }
    if (url.pathname === '/api/notifications') return notificationRequest(request, this.ctx, this.env)
    const error = (status: number, error: string) => Response.json({ error }, { status })
    if (url.pathname === '/api/events') {
      if (request.headers.get('Upgrade') !== 'websocket') return error(426, 'Expected WebSocket')
      const [client, server] = Object.values(new WebSocketPair())
      this.ctx.acceptWebSocket(server)
      server.send(JSON.stringify({ revision: this.state().revision }))
      this.diagnostics.record('socket', 'ok')
      return new Response(null, { status: 101, webSocket: client })
    }
    if (url.pathname === '/api/mcp') {
      const command = await request.json<McpCommand>().catch(() => null)
      if (!command || typeof command.type !== 'string') return error(400, 'Invalid command')
      const state = this.state()
      const bots = state.bots.map(b => b.id)
      if (command.type === 'decide') {
        if (this.deciding.has(command.requestId)) return error(400, 'Decision in progress')
        this.deciding.add(command.requestId)
      }
      try {
        // Secure a wakeup before allowing a non-repeatable write. Retry only
        // the alarm, never the decision; an outage leaves approval pending.
        if (command.type === 'decide' && state.runs.some(r => r.status === 'waiting' && r.requestId === command.requestId)) {
          for (let tries = 0; ; tries++) {
            try { await this.ctx.storage.setAlarm(Date.now()); break }
            catch { if (tries === 2) return error(503, 'Could not schedule approval. Try again.') }
          }
        }
        const reply = await this.mcp.execute(command, bots, url.origin + '/mcp-callback')
        this.diagnostics.record('mcp', reply.request?.status ?? 'ok', undefined, Date.now() - started)
        return Response.json(reply, { headers: { 'cache-control': 'no-store' } })
      } catch (e) {
        this.diagnostics.record('mcp', 'failed', undefined, Date.now() - started)
        return error(400, e instanceof Error ? e.message : 'Connection failed')
      } finally {
        if (command.type === 'decide') this.deciding.delete(command.requestId)
      }
    }
    if (request.method === 'GET') {
      const state = this.state()
      if (url.searchParams.get('since') !== String(state.revision)) this.diagnostics.record('sync', 'ok')
      return url.searchParams.get('since') === String(state.revision)
        ? new Response(null, { status: 204 }) : this.ownerView(state)
    }
    const cmd = await request.json<Command>().catch(() => null)
    if (!cmd || !this.commands.has(cmd.type)) return error(400, 'Invalid command')
    const state = this.state()
    let dispatch = false
    let stop: string | undefined
    const { kv } = this.ctx.storage
    const add = cmd.type === 'pack.add' || cmd.type === 'expense.add'
    let receipt: RunReceipt | undefined
    if (cmd.type === 'run.retry' || ((cmd.type === 'message.send' || add) && cmd.clientId !== undefined)) {
      const { clientId } = cmd
      if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 200 || /[\uD800-\uDFFF]/u.test(clientId)) return error(400, 'Invalid clientId')
      const found = kv.get<Receipt>('client:' + clientId)
      if (found && (add || 'type' in found)) {
        const matches = add && 'type' in found && found.type === cmd.type && found.label === cmd.label &&
          (cmd.type === 'pack.add' || found.cost === cmd.cost)
        return matches ? this.ownerView(state) : error(409, 'clientId already used')
      }
      receipt = found
    }
    switch (cmd.type) {
      case 'message.send':
      case 'run.retry':
      case 'run.cancel':
      case 'run.reassign': {
        const send = cmd.type === 'message.send'
        const create = send && !receipt
        const requested = send ? undefined : cmd.runId
        const id = receipt?.runId ?? requested
        const task = id ? state.runs.find(r => r.id === id) : undefined
        const prior = task && !receipt ? kv.get<Assignment>(task.id) : undefined
        const thread = state.threads.find(t => t.id === (send ? cmd.threadId : task?.threadId))
        const bot = send || cmd.type === 'run.reassign' ? state.bots.find(b => b.id === cmd.botId) : undefined
        const clientId = send || cmd.type === 'run.retry' ? cmd.clientId : undefined
        const original = send && receipt ? state.messages.find(m => m.clientId === cmd.clientId) : undefined
        const file = send ? cmd.attachment : undefined
        const text = send && typeof cmd.text === 'string' ? cmd.text : undefined
        const plan: RunPlan = dispatchJson(kernel, 'relay_command', {
          kind: cmd.type, clientId, botId: bot?.id, threadId: thread?.id, members: thread?.botIds ?? [],
          runId: create ? crypto.randomUUID() : requested === receipt?.runId ? receipt?.runId : prior?.id,
          messageId: create ? crypto.randomUUID() : prior?.messageId,
          fresh: !receipt && cmd.type !== 'run.cancel' ? crypto.randomUUID() : undefined,
          units: text?.length, blank: !text?.trim(), attached: !!file, validFile: file === undefined || validAttachment(file),
          receiptId: receipt?.runId, receiptBot: receipt?.botId, originalThread: original?.threadId,
          samePayload: !!original && original.text === text && original.attachment?.name === file?.name &&
            original.attachment?.type === file?.type && (!original.attachment || kv.get('file:' + original.id) === file?.data),
          status: task ? statuses.indexOf(task.status) : -1, invoking: !!prior && !!kv.get('invoking:' + id),
          attempt: prior?.attempt, ledger: prior?.ledger, step: prior?.step,
        })
        if ('error' in plan) return error(plan.status, plan.error)
        if ('replay' in plan) {
          this.diagnostics.record(plan.event, 'replay', { id: plan.replay })
          if (plan.wake) await this.ctx.storage.setAlarm(Date.now())
          return this.ownerView(state)
        }
        dispatch = plan.wake
        stop = plan.stop
        const { assignment, patch } = plan
        if (send) {
          const { id, messageId } = assignment
          const { threadId, text } = cmd
          if (file) kv.put('file:' + messageId, file.data)
          state.messages.push({ id: messageId, threadId, author: 'user', text, clientId, createdAt: Date.now(),
            attachment: file && { name: file.name, type: file.type, data: '' } })
          state.runs.push({ id, messageId, threadId, botId: patch.botId!, text: patch.text, status: patch.status })
        } else {
          if (!task || !prior) throw new Error('Missing run assignment')
          delete task.code
          delete task.requestId
          Object.assign(task, patch)
        }
        if (plan.clearResume) kv.delete('resume:' + assignment.id)
        if (plan.receipt) kv.put('client:' + clientId, plan.receipt)
        if (dispatch) kv.put(assignment.id, assignment)
        authenticated(assignment)
        this.diagnostics.record(plan.event, patch.status, assignment)
        if (patch.status === 'cancelled') this.diagnostics.checkpoint()
        break
      }
      case 'executor.read': {
        const thread = state.threads.find(t => t.id === cmd.threadId)
        if (!thread || thread.botIds.length !== 1 || thread.id !== thread.botIds[0]) {
          return error(403, 'Select a private conversation')
        }
        const text = 'Things: 2 pending Big Sur tasks.'
        state.messages.push({ id: crypto.randomUUID(), author: thread.id, threadId: thread.id, text, createdAt: Date.now() })
        break
      }
      default:
        try { applyCommand(state, cmd) } catch (e) {
          return error(400, e instanceof Error ? e.message : 'Invalid operation')
        }
        if (add && cmd.clientId) {
          kv.put('client:' + cmd.clientId, { type: cmd.type, label: cmd.label,
            cost: cmd.type === 'expense.add' ? cmd.cost : undefined })
        }
        if (cmd.type === 'memory.share' || cmd.type === 'memory.revoke') {
          if (cmd.type === 'memory.revoke') {
            // A provider may disconnect after requesting approval but before
            // saving its checkpoint. Invalidate by request, not waiting run.
            this.mcp.invalidate(r => r.botId === cmd.botId && (!r.memoryIds || r.memoryIds.includes(cmd.memoryId)))
            dispatch = state.runs.some(r => r.status === 'waiting')
          }
          const fact = state.memories.find(m => m.id === cmd.memoryId)!
          const source = state.bots.find(b => b.id === fact.botId)!
          // History survives revocation, so record the handoff without copying the fact.
          const text = cmd.type === 'memory.share'
            ? `I can now use a memory from ${source.name} in this conversation.`
            : `You revoked access to a memory from ${source.name}.`
          state.messages.push({ id: crypto.randomUUID(), threadId: cmd.botId, author: cmd.botId, text, createdAt: Date.now() })
        }
    }
    this.save(state)
    if (dispatch) await this.ctx.storage.setAlarm(Date.now())
    if (stop) this.ctx.waitUntil(this.env.RUNS.getByName(stop).cancel())
    return this.ownerView(state)
  }

  override async alarm() {
    const state = this.state()
    const { kv } = this.ctx.storage
    const waiting = state.runs.filter(r => r.status === 'waiting')
    const requests = waiting.length ? this.mcp.snapshot().requests : []
    let resumed = false
    let deciding = false
    for (const task of waiting) {
      const request = requests.find(r => r.id === task.requestId)
      if (!request) continue
      // MCP marks a write uncertain before network I/O. Only after a restart
      // with no live decision is that marker itself the final result.
      const resume = policy.relay_resume(requestStates.indexOf(request.status), this.deciding.has(request.id))
      deciding ||= resume === -1
      if (resume !== 1) continue
      const pending = kv.get<NonNullable<Output['approval']>>('pending:' + task.id)!
      const toolResult = toolOutput(request.tool, request)
      kv.put('resume:' + task.id, { continuation: pending.continuation, toolResult })
      kv.delete('pending:' + task.id)
      const assignment = kv.get<Assignment>(task.id)!
      this.diagnostics.record('approval', request.status, assignment)
      assignment.ledger ??= assignment.attempt
      const resumedAttempt = { ...assignment, attempt: crypto.randomUUID(), step: pending.step }
      kv.put(task.id, resumedAttempt)
      this.diagnostics.record('resume', 'queued', resumedAttempt)
      task.status = next(task, 'resume')
      delete task.requestId
      resumed = true
    }
    if (resumed) this.save(state)
    const queued = state.runs.filter(r => r.status === 'queued').map(r => kv.get<Assignment>(r.id)!)
    if (!queued.length && !deciding) return
    // Keep retrying dispatch until a Run claims its assignment, even if the
    // first delivery or the response to it is lost.
    await this.ctx.storage.setAlarm(Date.now() + 5000)
    await Promise.allSettled(queued.map(async a => {
      const start = Date.now()
      try {
        await this.env.RUNS.getByName(a.attempt).enqueue(a)
        this.diagnostics.record('dispatch', 'ok', a, Date.now() - start)
      } catch {
        this.diagnostics.record('dispatch', 'uncertain', a, Date.now() - start)
      }
    }))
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
    const recovering = state.runs.some(r => r.id === a.id && r.status === 'running')
    const task = this.advance(state, a, 'start')
    this.diagnostics.record('claim', !task ? 'stale' : recovering ? 'recovered' : 'started', a)
    if (!task) return null
    this.diagnostics.checkpoint()
    const origin = state.messages.findIndex(m => m.id === task.messageId)
    const { text: prompt, attachment } = state.messages[origin]
    // Reassignment grants the originating prompt only, never the original DM.
    const { member, memories, grants, canRead } = botContext(state, task.threadId, task.botId)
    const resume = member ? this.ctx.storage.kv.get<Checkpoint>('resume:' + task.id) : undefined
    // A continuation can quote a history tool result. Never replay one after
    // revocation or silently repeat a write that was already approved.
    if (resume && task.memoryIds?.some(id => !grants.has(id))) {
      task.status = next(task, 'fail')
      task.text = 'Memory access changed during approval. Start a new message.'
      this.save(state)
      return null
    }
    task.memoryIds = [...grants]
    const history = member ? historyFor(state, visibleTurns(state, canRead, origin)) : []
    task.text = ''
    this.save(state)
    const bot = state.bots.find(b => b.id === task.botId)!
    // A bot's grants are private to its own DM. Group membership isn't a tool grant.
    const tools = task.threadId === bot.id ? this.mcp.snapshot().connections.flatMap(c =>
      c.tools.filter(t => c.grants.some(g => g.botId === bot.id && g.tool === t.name))
        .map(t => ({ ...t, connectionId: c.id, connection: c.name }))) : []
    if (member && history.length) tools.push(...historyTools)
    if (member && attachment) attachment.data = this.ctx.storage.kv.get<string>('file:' + task.messageId)!
    return { bot: bot.name, instructions: bot.instructions, model: bot.model, prompt, memories, history, tools,
      ...(member ? { attachment, ...resume } : {}) }
  }

  recall(a: Assignment, name: string, args: Args) {
    const state = this.state()
    const task = this.advance(state, a, 'progress')
    if (!task) throw new Error('Inactive assignment')
    const { member, canRead } = botContext(state, task.threadId, task.botId)
    if (!member) throw new Error('History unavailable')
    // Recheck current grants and restrict new shares to the next claim. Only
    // claim-time grants are recorded as dependencies on the eventual reply.
    const origin = state.messages.findIndex(m => m.id === task.messageId)
    const turns = visibleTurns(state, m => canRead(m) && !m.memoryIds?.some(id => !task.memoryIds?.includes(id)), origin)
    return { id: name, status: 'completed' as const, result: retrieve(turns, name, args) }
  }

  async invoke(a: Assignment, step: number, connectionId: string, tool: string, args: Args) {
    const state = this.state()
    const task = this.advance(state, a, 'progress')
    if (!task || task.threadId !== task.botId) throw new Error('Inactive assignment')
    // Retries and recovered attempts share the original run's invocation ledger.
    // Fence cancellation from before the manager queues work through publication
    // of the waiting state, including the gap between two Durable Object RPCs.
    const lock = 'invoking:' + task.id
    const { kv } = this.ctx.storage
    kv.put(lock, true)
    let pending = false
    const started = Date.now()
    try {
      const { request } = await this.mcp.execute({ type: 'call', connectionId, botId: task.botId, tool, args },
        state.bots.map(b => b.id), '', `${a.ledger ?? a.attempt}:${step}`, () => {
          // Recheck after waiting for the connection queue, before dispatch.
          if (!task.memoryIds?.length) return []
          const { grants } = botContext(this.state(), task.threadId, task.botId)
          if (task.memoryIds.some(id => !grants.has(id))) throw new Error('Memory access changed')
          return task.memoryIds
        })
      if (!request) throw new Error('Missing tool response')
      pending = request.status === 'pending'
      this.diagnostics.record('tool', request.status, a, Date.now() - started)
      return { id: request.id, status: request.status, result: request.result }
    } catch (error) {
      this.diagnostics.record('tool', 'failed', a, Date.now() - started)
      throw error
    } finally {
      if (!pending) kv.delete(lock)
    }
  }

  progress(a: Assignment, text: string) {
    const state = this.state()
    const task = this.advance(state, a, 'progress')
    if (!task) return false
    task.text = text
    this.save(state)
    return true
  }

  async finish(a: Assignment, output: Output, recovered = false) {
    const state = this.state()
    const task = state.runs.find(r => r.id === a.id)
    const dest = policy.relay_publish(task ? statuses.indexOf(task.status) : -1,
      this.ctx.storage.kv.get<Assignment>(a.id)?.attempt === a.attempt, !!output.approval,
      task?.requestId === output.approval?.requestId, output.failed)
    if (!task || dest < 0) {
      this.diagnostics.record('publish', 'stale', a)
      if (dest === -2) await this.ctx.storage.setAlarm(Date.now())
      return
    }
    let status = statuses[dest]
    if (recovered) this.diagnostics.record('publish', 'recovered', a)
    if (output.timing) {
      const { start, end, first, lostProgress, connect } = output.timing
      if (first !== undefined) this.diagnostics.record('firstDelta', 'ok', a, first - start, first)
      if (lostProgress) this.diagnostics.record('progress', 'uncertain', a)
      this.diagnostics.record('provider', connect ? 'connect' : status, a, end - start, end)
    }
    this.ctx.storage.kv.delete('invoking:' + task.id)
    // Old provider checkpoints may still request the fixture-only packing app.
    const pack = this.fixtures && output.pack
    if (status === 'completed' && pack) {
      // Plugin rejection is deterministic, even for a recovered checkpoint.
      // Leave storage and RPC errors outside this catch so publication retries.
      try { applyCommand(state, { type: 'pack.create', items: output.items }) }
      catch {
        status = next(task, 'fail')
        output = { failed: true, pack: false, text: 'Could not create the packing list. Try again.' }
      }
    }
    task.status = status
    task.text = output.text
    if (status === 'waiting') {
      task.requestId = output.approval!.requestId
      this.ctx.storage.kv.put('pending:' + task.id, output.approval)
    } else task.code = output.code
    if (status === 'completed') {
      this.ctx.storage.kv.delete('resume:' + task.id)
      state.messages.push({ id: crypto.randomUUID(), replyTo: task.messageId, threadId: task.threadId, author: task.botId, createdAt: Date.now(),
        text: task.text, ...(task.memoryIds?.length ? { memoryIds: task.memoryIds } : {}),
        ...(pack ? { app: 'pack' as const } : {}) })
      delete task.memoryIds
    }
    this.save(state)
    this.diagnostics.record('publish', status, a)
    this.diagnostics.checkpoint()
    // The decision may already have arrived between invoke and publication.
    if (status === 'waiting') return this.ctx.storage.setAlarm(Date.now())
    if (status === 'completed') {
      const started = Date.now()
      this.ctx.waitUntil(notifyCompletion(this.ctx, this.env, task.threadId).catch(() => 'failed' as const).then(outcome => {
        this.diagnostics.record('notification', outcome, a, Date.now() - started)
        if (outcome !== 'skipped') this.diagnostics.checkpoint()
      }))
    }
  }
}

export class Run extends DurableObject<Env> {
  private controller?: AbortController

  async enqueue(a: Assignment) {
    const { storage } = this.ctx
    if (storage.kv.get('assignment')) {
      if (storage.kv.get('done') || await storage.getAlarm() !== null) return
    } else storage.kv.put('assignment', a)
    await storage.setAlarm(Date.now())
  }

  async cancel() {
    this.controller?.abort()
    this.ctx.storage.kv.put('done', true)
    await this.ctx.storage.deleteAlarm()
  }

  override async alarm() {
    const { storage } = this.ctx
    if (storage.kv.get('done')) return storage.deleteAlarm()
    const a = storage.kv.get<Assignment>('assignment')!
    const workspace = this.env.WORKSPACES.getByName('owner')
    // One active alarm per object. Arm the recovery tick before leaving the
    // object; retry publication from the checkpoint without rerunning tools.
    await storage.setAlarm(Date.now() + 15000)
    let output = storage.kv.get<Output>('output')
    const recovered = !!output
    if (!output) {
      this.controller = new AbortController()
      const input = await workspace.claim(a)
      if (!input) return storage.deleteAlarm()
      output = { text: '', pack: false, failed: false }
      const timing: NonNullable<Output['timing']> = { start: Date.now(), end: 0 }
      let lastUpdate = 0
      try {
        const provider = providerFor(this.env)
        let step = a.step ?? 0
        let pending: string | undefined
        const stream = provider.stream(input, this.env, this.controller.signal, async (target, args) => {
          if (target.connectionId === 'relay:history') return workspace.recall(a, target.name, args)
          const request = await workspace.invoke(a, step++, target.connectionId, target.name, args)
          if (request.status === 'pending') pending = request.id
          return request
        })
        for await (const event of stream) {
          if (!provider.events.includes(event.type)) throw new Error('Undeclared provider event')
          if (event.type === 'approval') {
            if (!pending || pending !== event.requestId) throw new Error('Unexpected approval')
            output.approval = { requestId: pending, continuation: event.continuation, step }
            break
          }
          if (event.type === 'pack.create') {
            output.pack = true
            output.items = event.items
          } else {
            timing.first ??= Date.now()
            output.text += event.text
          }
          if (Date.now() - lastUpdate >= 200) {
            // Progress is advisory. A lost RPC must not fail the provider turn
            // or drop an approval event that follows this partial delta.
            try {
              if (!await workspace.progress(a, output.text)) return storage.deleteAlarm()
            } catch { timing.lostProgress = true }
            lastUpdate = Date.now()
          }
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : ''
        timing.connect = ['Connect ChatGPT to continue', 'Connect Claude to continue', 'Connect OpenCode Zen to continue'].includes(message)
        output = timing.connect
          ? { text: message, code: message === 'Connect ChatGPT to continue' ? 'connect' : undefined, failed: true, pack: false }
          : { text: 'Could not finish the reply. Check provider sign-in and try again.', failed: true, pack: false }
      }
      timing.end = Date.now()
      output.timing = timing
      storage.kv.put('output', output)
    }
    await workspace.finish(a, output, recovered)
    storage.kv.put('done', true)
    storage.kv.delete('output')
    await storage.deleteAlarm()
  }
}
