import { httpTransport } from './transport/index'
import { stdioTransport, type StdioEnv } from './stdio/index'
import type { Tool, Transport } from './types'

// The browser demo cannot open a network connection or spawn a process.
const demoTools: Tool[] = [
  { name: 'weather', description: 'Get the sample forecast for a city.', readOnly: true,
    inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } },
  { name: 'post_note', description: 'Simulate posting a note. Nothing is sent.', readOnly: false,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
]

export function transport(env: StdioEnv & { RELAY_FIXTURES?: string }): Transport {
  if (env.RELAY_FIXTURES === '1') {
    const disabled = async (): Promise<never> => { throw new Error('Sign-in disabled in demo') }
    return {
      begin: disabled, complete: disabled,
      async list() { return demoTools },
      async call(_target, tool, args) {
        if (tool === 'weather') return `${args.city}: 63°F and foggy (sample forecast).`
        if (tool === 'post_note') return `Simulated note: ${args.text}`
        throw new Error('Unknown demo tool')
      },
    }
  }
  const stdio = stdioTransport(env)
  return {
    begin: httpTransport.begin, complete: httpTransport.complete,
    list: target => (target.type === 'stdio' ? stdio : httpTransport).list(target),
    call: (target, tool, args) => (target.type === 'stdio' ? stdio : httpTransport).call(target, tool, args),
  }
}
