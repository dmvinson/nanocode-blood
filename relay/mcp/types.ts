export type Args = Record<string, unknown>
export interface Tool {
  name: string
  description: string
  inputSchema: Args
  readOnly: boolean
}
export type Auth = { type: 'none' } | { type: 'bearer'; token: string }
  | { type: 'headers'; headers: Record<string, string> }
  | { type: 'oauth'; clientId?: string }
export type Target = { type: 'http'; url: string; auth: Auth }
  | { type: 'stdio'; server: string } | { type: 'fixture' }
export interface Connection {
  id: string
  name: string
  kind: Target['type']
  auth: Auth['type']
  tools: Tool[]
  grants: { botId: string; tool: string; mode: 'ask' | 'auto' }[]
}
export interface Call {
  connectionId: string
  botId: string
  tool: string
  args: Args
}
export interface RequestRecord extends Call {
  id: string
  memoryIds?: string[]
  status: 'pending' | 'rejected' | 'invalidated' | 'running' | 'completed' | 'failed' | 'uncertain'
  result?: string
}
export function toolOutput(name: string, { status, result }: Pick<RequestRecord, 'status' | 'result'>) {
  return status === 'completed' ? result || 'Tool completed.'
    : `${name}: ${status}. Check Approvals before retrying.`
}
export interface McpState {
  connections: Connection[]
  requests: RequestRecord[]
  servers: string[]
  fixtures: boolean
}
export type McpCommand =
  | { type: 'connect'; name: string; target: Target }
  | { type: 'oauth.callback'; url: string }
  | { type: 'refresh' | 'disconnect'; connectionId: string }
  | { type: 'grant'; connectionId: string; botId: string; tool: string; mode: 'off' | 'ask' | 'auto' }
  | ({ type: 'call' } & Call)
  | { type: 'decide'; requestId: string; approve: boolean }
export interface McpReply {
  authorizeUrl?: string
  request?: RequestRecord
}
export interface Transport {
  list(target: Target): Promise<Tool[]>
  call(target: Target, tool: string, args: Args, beforeDispatch: () => void): Promise<string>
  begin(target: Target, redirectUri: string): Promise<{ authorizeUrl: string; pending: unknown }>
  complete(pending: unknown, callbackUrl: string): Promise<Target>
}
