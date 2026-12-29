import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'
import type { Args } from '../types'
import { callResult, initialize, listTools, object, version } from '../transport/protocol'

interface Env {
  SANDBOX: DurableObjectNamespace<Sandbox>
  SERVERS: Record<string, string[]>
}

// No HTTP endpoint. Only the private service binding can launch a sandbox.
export default class Stdio extends WorkerEntrypoint<Env> {
  #launch(server: string, call?: { tool: string; args: Args }) {
    const { SERVERS, SANDBOX } = this.env
    if (typeof server !== 'string' || !Object.hasOwn(SERVERS, server)) throw new Error('Unknown stdio server')
    const argv = SERVERS[server]
    if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string')) {
      throw new Error('Invalid stdio configuration')
    }
    return SANDBOX.get(SANDBOX.newUniqueId()).run(argv, call)
  }

  async list(server: string) {
    const result = await this.#launch(server)
    if (!Array.isArray(result)) throw new Error('Expected tools')
    return result
  }

  async call(server: string, tool: string, args: Args) {
    const result = await this.#launch(server, { tool, args })
    if (typeof result !== 'string') throw new Error('Expected tool result')
    return result
  }
}

export class Sandbox extends DurableObject<Env> {
  async run(argv: string[], call?: { tool: string; args: Args }) {
    const container = this.ctx.container
    if (!container) throw new Error('Missing stdio container')
    container.start({ image: container.images.stdio, enableInternet: false })
    try {
      const process = await container.exec(argv, {
        stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', signal: AbortSignal.timeout(30_000),
      })
      const writer = process.stdin!.getWriter()
      const reader = process.stdout!.getReader()
      const decoder = new TextDecoder('utf-8', { fatal: true })
      const write = (message: Args) => writer.write(new TextEncoder().encode(JSON.stringify(message) + '\n'))
      let buffer = ''
      let remaining = 2 * 1024 * 1024
      async function exchange(message: Args): Promise<Args> {
        await write(message)
        for (;;) {
          const end = buffer.indexOf('\n')
          if (end < 0) {
            const chunk = await reader.read()
            if (chunk.done) throw new Error('MCP server closed stdout')
            remaining -= chunk.value.byteLength
            if (remaining < 0) throw new Error('MCP output too large')
            buffer += decoder.decode(chunk.value, { stream: true })
            continue
          }
          const frame = JSON.parse(buffer.slice(0, end))
          buffer = buffer.slice(end + 1)
          if (frame.jsonrpc !== '2.0') throw new Error('Invalid MCP response')
          if (typeof frame.method === 'string') {
            if (frame.id !== undefined) {
              const reply = frame.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Unsupported method' } }
              await write({ jsonrpc: '2.0', id: frame.id, ...reply })
            }
            continue
          }
          if (frame.id !== message.id || frame.error || !object(frame.result)) {
            throw new Error('MCP request failed')
          }
          return frame.result
        }
      }
      version(await exchange(initialize))
      await write({ jsonrpc: '2.0', method: 'notifications/initialized' })
      let id = 1
      const request = (method: string, params: Args) => exchange({ jsonrpc: '2.0', id: ++id, method, params })
      const result = call
        ? callResult(await request('tools/call', { name: call.tool, arguments: call.args }))
        : await listTools(request)
      await writer.close()
      return result
    } finally {
      await container.destroy()
    }
  }
}
