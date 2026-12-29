import type { McpState, Tool } from './mcp/types'

// MCP secrets and grant records live outside the app reducer and its storage.
export type OwnerState = State & { mcp: McpState; launcher: Launcher }
// Only ProviderInput crosses the model boundary. IDs are opaque strings.
export type App = 'pack' | 'trip' | 'expenses' | 'notes'
export type Launcher = { version: 1; tiles: { target: App | 'connections' | 'memory' | 'approvals'; title: string }[] }
export interface Plugin {
  id: string
  version: string
  access: string[]
  commands: string[]
  events: string[]
}
export interface Attachment { name: string; type: string; data: string }
export interface State {
  revision: number
  bots: { id: string; name: string; instructions?: string; model?: string }[]
  threads: { id: string; name: string; botIds: string[] }[]
  messages: { id: string; threadId: string; author: string; text: string; createdAt?: number; app?: App; clientId?: string; replyTo?: string; attachment?: Attachment; memoryIds?: string[] }[]
  runs: {
    id: string; threadId: string; botId: string; messageId?: string; requestId?: string; retryClientId?: string
    status: 'queued' | 'running' | 'waiting' | 'completed' | 'cancelled' | 'failed'
    text: string; code?: 'connect'; memoryIds?: string[]
  }[]
  pack: { id: string; label: string; done: boolean }[]
  camps: { id: string; name: string; cost: number }[]
  campId: string
  expenses: { id: string; label: string; cost: number }[]
  note: string
  memories: { id: string; botId: string; text: string; sharedWith: string[] }[]
  approvals: { id: string; text: string; status: 'pending' | 'approved' | 'rejected' | 'sent' | 'invalidated' }[]
}

export type AppCommand =
  | { type: 'bot.create'; name: string; instructions?: string; model?: string }
  | { type: 'bot.update'; botId: string; name: string; instructions: string; model: string }
  | { type: 'group.create'; name: string; botIds: string[] }
  | { type: 'pack.create'; items?: string[] }
  | { type: 'pack.add'; label: string; clientId?: string }
  | { type: 'pack.remove'; itemId: string }
  | { type: 'expense.add'; label: string; cost: number; clientId?: string }
  | { type: 'expense.remove'; expenseId: string }
  | { type: 'pack.toggle'; itemId: string; done: boolean }
  | { type: 'trip.select'; campId: string }
  | { type: 'note.edit'; text: string }
  | { type: 'memory.add'; botId: string; text: string }
  | { type: 'memory.share' | 'memory.revoke'; memoryId: string; botId: string }
  | { type: 'send.propose' }
  | { type: 'approval.decide'; approvalId: string; approve: boolean }
  | { type: 'send.simulate'; approvalId: string }

export type Command = AppCommand
  | { type: 'message.send'; threadId: string; botId: string; text: string; clientId?: string; attachment?: Attachment }
  | { type: 'run.retry'; runId: string; clientId: string }
  | { type: 'run.cancel'; runId: string }
  | { type: 'run.reassign'; runId: string; botId: string }
  | { type: 'executor.read'; threadId: string }

export interface ProviderInput {
  bot: string
  instructions?: string
  model?: string
  attachment?: Attachment
  continuation?: string
  toolResult?: string
  prompt: string
  memories: string[]
  history: ({ role: 'user'; text: string } | { role: 'assistant'; bot: string; text: string })[]
  tools?: (Tool & { connectionId: string; connection: string })[]
}
export type ProviderEvent = { type: 'delta'; text: string } | { type: 'pack.create'; items?: string[] }
  | { type: 'approval'; requestId: string; continuation: string }
