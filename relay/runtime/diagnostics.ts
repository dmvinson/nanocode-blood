import kernel from './dist/kernel.wasm'

const evict = new WebAssembly.Instance(kernel).exports.relay_evict as
  (size: number, ambient: number, oldest: number, turn: number) => number
const stages = ['auth', 'send', 'retry', 'reassign', 'cancel', 'dispatch', 'claim', 'provider',
  'firstDelta', 'progress', 'tool', 'approval', 'resume', 'publish', 'notification', 'mcp', 'sync', 'socket'] as const
const outcomes = ['ok', 'failed', 'partial', 'skipped', 'queued', 'started', 'recovered', 'replay', 'stale',
  'connect', 'pending', 'rejected', 'invalidated', 'running', 'completed', 'uncertain', 'waiting', 'cancelled'] as const
type Stage = typeof stages[number]
type Outcome = typeof outcomes[number]
type Sample = { at: number; stage: Stage; outcome: Outcome; run?: string; attempt?: string; ms?: number }
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i
const day = 86_400_000

// Keep polling and streaming off the storage path. Only checkpoint on a turn
// boundary; an eviction can lose the tail, never the conversation itself.
export class Diagnostics {
  private events: Sample[] = []
  private kv: DurableObjectStorage['kv']

  constructor(kv: DurableObjectStorage['kv']) {
    this.kv = kv
    try { this.events = kv.get<Sample[]>('diagnostics:v1') ?? [] } catch { /* optional */ }
  }

  record(stage: Stage, outcome: Outcome, a?: { id: string; attempt?: string }, ms?: number, at = Date.now()) {
    if (!stages.includes(stage) || !outcomes.includes(outcome) || !Number.isSafeInteger(at)) return
    const sample: Sample = { at, stage, outcome }
    if (a) {
      if (typeof a.id !== 'string' || !uuid.test(a.id)) return
      if (a.attempt !== undefined && (typeof a.attempt !== 'string' || !uuid.test(a.attempt))) return
      sample.run = a.id
      sample.attempt = a.attempt
    }
    if (stage === 'claim' && outcome === 'started') {
      const queued = this.events.find(e => e.attempt === sample.attempt && e.outcome === 'queued')
      if (queued) ms = at - queued.at
    }
    if (ms !== undefined && Number.isSafeInteger(ms) && ms >= 0 && ms <= day) sample.ms = ms
    let ambient = 0, oldest = -1
    for (let i = 0; i < this.events.length; i++) {
      if (!this.events[i].run) { ambient++; oldest = i }
    }
    const index = evict(this.events.length, ambient, oldest, Number(!!a))
    if (index === -2) return
    if (index >= 0) this.events.splice(index, 1)
    this.events.unshift(sample)
  }

  private recent() {
    const now = Date.now()
    this.events = this.events.filter(e => e.at <= now && now - e.at < day)
    return this.events
  }

  checkpoint() {
    try { this.kv.put('diagnostics:v1', this.recent()) } catch { /* best effort */ }
  }

  response() {
    return Response.json({ events: this.recent().slice().sort((a, b) => b.at - a.at) },
      { headers: { 'cache-control': 'private, no-store' } })
  }
}
