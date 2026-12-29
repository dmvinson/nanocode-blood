import type { ProviderInput, State } from '../contract'
import kernel from './dist/kernel.wasm'
import { policy } from './policy'

type Turn = State['messages']
type History = ProviderInput['history']
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

// A reply may arrive after a later prompt. Anchor the cutoff at its parent,
// so recovering an older assignment never exposes future turns.
export function visibleTurns(state: State, canRead: (message: Turn[number]) => boolean, before = state.messages.length) {
  const turns = new Map<string, Turn>()
  for (const [index, message] of state.messages.entries()) {
    if (!canRead(message)) continue
    if (message.replyTo) turns.get(message.replyTo)?.push(message)
    else if (index < before) turns.set(message.id, [message])
  }
  return [...turns.values()]
}

// Rebuild from the authorized view. No parent text, date, or handle survives
// a change to the underlying grants. Legacy messages have no invented dates.
function summarize(turns: Turn[]) {
  const first = turns[0][0]
  const last = turns.at(-1)![0]
  // Blood reads at most 512 UTF-8 bytes from either edge. Keeping that
  // many UTF-16 units on each side leaves any split pair in the discarded middle.
  const bytes = encoder.encode(turns.map(turn => {
    const text = turn.map(m => `${m.author}: ${m.text}`).join(' ')
    return (text.length > 1024 ? text.slice(0, 512) + text.slice(-512) : text).replace(/[\x00-\x1f]/g, ' ')
  }).join('\0'))
  const wasm = new WebAssembly.Instance(kernel).exports as {
    memory: WebAssembly.Memory
    blood_alloc(size: number, align: number): number
    relay_compact(ptr: number, length: number, out: number, capacity: number): number
  }
  const ptr = wasm.blood_alloc(bytes.length, 16)
  const out = wasm.blood_alloc(512, 16)
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes)
  const length = wasm.relay_compact(ptr, bytes.length, out, 512)
  const excerpt = decoder.decode(new Uint8Array(wasm.memory.buffer, out, length))
  const dates = first.createdAt == null || last.createdAt == null ? '' :
    ` ${new Date(first.createdAt).toISOString()} to ${new Date(last.createdAt).toISOString()}`
  return `[${turns.length} turns${dates}; history_zoom id=${first.id}:${last.id}]\n${excerpt}`
}

export function zoomChildren(turns: Turn[], width: number) {
  const children = []
  for (let i = 0; i < turns.length; i += width) children.push(summarize(turns.slice(i, i + width)))
  return children.join('\n')
}

// Cover the oldest turns with at most eight spans. Simulations check this loop.
export function* coverSpans(count: number) {
  for (let start = 0, slots = 8; start < count; slots--) {
    const width = policy.relay_span(count - start, slots)
    if (width <= 0) throw new Error('Cannot cover history')
    yield { start, width }
    start += width
  }
}

// Measure the serialized history, including escaped text, roles and bot names.
// Of 64 kB, reserve 8 × 2 kB for summaries (512 bytes before JSON escaping,
// plus the dates, handle, and role). Never split a prompt from its replies.
export function historyFor(state: State, turns: Turn[]): History {
  const recent: History[] = []
  let remaining = 48_000
  let end = turns.length
  while (end) {
    const turn: History = turns[end - 1].map(({ author, text }) => author === 'user'
      ? { role: 'user', text }
      : { role: 'assistant', bot: state.bots.find(b => b.id === author)?.name ?? author, text })
    remaining = policy.relay_recent(remaining, encoder.encode(JSON.stringify(turn)).length)
    if (remaining < 0) break
    recent.push(turn)
    end--
  }
  const history: History = []
  for (const { start, width } of coverSpans(end)) {
    const text = summarize(turns.slice(start, Math.min(start + width, end)))
    history.push({ role: 'assistant', bot: 'Relay history', text })
  }
  return history.concat(recent.reverse().flat())
}
