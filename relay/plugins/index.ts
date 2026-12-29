import type { AppCommand, Plugin, State } from '../contract.ts'
import module from './dist/plugins.wasm'

export const plugins: Plugin[] = [
  { id: 'executor', version: '1.0.0', access: ['things.tasks.read'], commands: ['executor.read'], events: ['message.created'] },
  { id: 'messages', version: '1.0.0', access: ['threads', 'bots'], commands: ['bot.create', 'group.create', 'message.send', 'run.cancel', 'run.reassign'], events: ['message.created'] },
  { id: 'pack', version: '1.0.0', access: ['pack'], commands: ['pack.create', 'pack.add', 'pack.remove', 'pack.toggle'], events: ['pack.changed'] },
  { id: 'trip', version: '1.0.0', access: ['camps', 'expenses', 'notes'], commands: ['trip.select'], events: ['trip.selected'] },
  { id: 'expenses', version: '1.0.0', access: ['expenses'], commands: ['expense.add', 'expense.remove'], events: ['expenses.changed'] },
  { id: 'notes', version: '1.0.0', access: ['notes'], commands: ['note.edit'], events: ['note.changed'] },
  { id: 'memory', version: '1.0.0', access: ['memories'], commands: ['memory.add', 'memory.share', 'memory.revoke'], events: ['memory.changed'] },
  { id: 'approvals', version: '1.0.0', access: ['notes', 'approvals'], commands: ['send.propose', 'approval.decide', 'send.simulate'], events: ['approval.changed'] },
]

type Records = Omit<State, 'revision' | 'messages' | 'runs'>
type Recall = { type: 'recall'; name: string; botId: string }

function dispatch(state: State, command: AppCommand | Recall): Records | string[] {
  const { revision, messages, runs, ...records } = state
  const { type, ...args } = command
  const input = new TextEncoder().encode(JSON.stringify({ records, command: {
    name: '', botIds: [], itemId: '', campId: '', text: '', botId: '', memoryId: '',
    approvalId: '', label: '', cost: 0, expenseId: '', ...args, kind: type,
    uid: type === 'pack.add' || type === 'expense.add' ? crypto.randomUUID() : '',
  } }))
  // A fresh instance owns all scratch memory for this synchronous call.
  const wasm = new WebAssembly.Instance(module).exports as {
    memory: WebAssembly.Memory
    blood_alloc(size: number, align: number): number
    relay_dispatch(ptr: number, length: number, out: number, capacity: number): number
  }
  const ptr = wasm.blood_alloc(input.length, 16)
  const capacity = input.length * 2 + 2048
  const out = wasm.blood_alloc(capacity, 16)
  new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input)
  const length = wasm.relay_dispatch(ptr, input.length, out, capacity)
  if (length <= 0) throw new Error('Invalid plugin input or output')
  const result = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, out, length)))
  if (typeof result === 'string') throw new Error(result)
  return result
}

export function applyCommand(state: State, command: AppCommand): void {
  if (command.type === 'note.edit' && typeof command.text !== 'string') throw new Error('Missing note')
  const result = dispatch(state, command)
  if (Array.isArray(result)) throw new Error('Unknown command')
  Object.assign(state, result)
}

export function contextFor(state: State, threadId: string, botId: string): string[] {
  const thread = state.threads.find(t => t.id === threadId)
  if (!thread?.botIds.includes(botId)) return []
  const facts = dispatch(state, { type: 'recall', name: threadId, botId })
  if (!Array.isArray(facts)) throw new Error('Invalid memory result')
  return facts
}

// Filter at read time, before matching or summarizing. Never persist a second copy of a grant.
export function searchFor(state: State, threadId: string, botId: string, query: string): string[] {
  if (!state.threads.some(t => t.id === threadId && t.botIds.includes(botId))) return []
  const lines = contextFor(state, threadId, botId)
  for (const message of state.messages) {
    if (message.threadId === threadId) lines.push(message.text)
  }
  const needle = query.trim().toLowerCase()
  return lines.filter(line => line.toLowerCase().includes(needle))
}

export function summaryFor(state: State, threadId: string, botId: string): string {
  return searchFor(state, threadId, botId, '').slice(-5).join('\n')
}

export function initialState(fixtures: boolean): State {
  const bots = [{ id: 'scout', name: 'Scout' }, { id: 'writer', name: 'Writer' }]
  const camps = [
    { id: 'pfeiffer', name: 'Pfeiffer Big Sur', cost: 90 },
    { id: 'kirk', name: 'Kirk Creek', cost: 70 },
    { id: 'fernwood', name: 'Fernwood', cost: 150 },
  ]
  const state: State = {
    revision: 0, bots, messages: [], runs: [], pack: [], approvals: [],
    threads: [...bots.map(bot => ({ ...bot, botIds: [bot.id] })),
      { id: 'big-sur', name: 'Big Sur', botIds: ['scout', 'writer'] }],
    camps, campId: '', note: '', expenses: [
      { id: 'camp', label: '', cost: 0 }, { id: 'food', label: 'Groceries', cost: 60 },
      { id: 'gas', label: 'Gas', cost: 40 },
    ],
    memories: fixtures ? [
      { id: 'shortlist', botId: 'scout', text: `Big Sur shortlist: ${camps.map(c => c.name).join(', ')}.`, sharedWith: [] },
      { id: 'budget', botId: 'scout', text: 'My private trip budget is $275.', sharedWith: [] },
    ] : [],
  }
  applyCommand(state, { type: 'trip.select', campId: 'pfeiffer' })
  return state
}
