import type { Args, Target, Tool, Transport } from '../types'

export interface StdioEnv {
  MCP_STDIO_SERVERS?: string[]
  MCP_STDIO?: {
    list(server: string): Promise<Tool[]>
    call(server: string, tool: string, args: Args): Promise<string>
  }
}

export function servers(env: StdioEnv): string[] {
  return env.MCP_STDIO && Array.isArray(env.MCP_STDIO_SERVERS) ? env.MCP_STDIO_SERVERS : []
}

export function stdioTransport(env: StdioEnv): Pick<Transport, 'list' | 'call'> {
  function server(target: Target) {
    if (target.type !== 'stdio' || !servers(env).includes(target.server)) {
      throw new Error('Unknown stdio server')
    }
    return target.server
  }
  return {
    async list(target) {
      const name = server(target)
      return env.MCP_STDIO!.list(name)
    },
    async call(target, tool, args) {
      const name = server(target)
      return env.MCP_STDIO!.call(name, tool, args)
    },
  }
}
