import type { Plugin, ProviderEvent, ProviderInput } from '../contract'
import type { ProviderEnv } from './credentials'
export { RelayCredentials, credentialRequest, type ProviderEnv } from './credentials'

async function* events(response: Response) {
  if (!response.body) throw new Error('Empty event stream')
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop()!
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
      if (data === '[DONE]') return
      if (data) yield JSON.parse(data)
    }
  }
}

interface Provider extends Plugin {
  stream(input: ProviderInput, env: ProviderEnv, signal: AbortSignal): AsyncIterable<ProviderEvent>
}

const fixtures: Provider = {
  id: 'fixtures', version: '1.0.0', access: [], commands: ['model.stream'], events: ['delta', 'pack.create'],
  async *stream(input, _env, signal) {
    signal.throwIfAborted()
    const pack = /\bpack(?:ing)?\s+list\b/i.test(input.prompt)
    for (const text of pack ? ['Your packing list ', 'is ready.'] : ['I can help ', 'plan your trip.']) {
      await new Promise(resolve => setTimeout(resolve, 80))
      signal.throwIfAborted()
      yield { type: 'delta', text }
    }
    signal.throwIfAborted()
    if (pack) yield { type: 'pack.create' }
  },
}

const chatgpt: Provider = {
  id: 'chatgpt', version: '1.0.0', access: ['chatgpt.subscription'], commands: ['model.stream'],
  events: ['delta', 'pack.create'], stream: streamChatGPT,
}

export function providerFor(env: ProviderEnv): Provider {
  return env.RELAY_FIXTURES === '1' ? fixtures : chatgpt
}

async function* streamChatGPT(input: ProviderInput, env: ProviderEnv, signal: AbortSignal): AsyncIterable<ProviderEvent> {
  signal.throwIfAborted()
  const token = await env.CREDENTIALS?.getByName('chatgpt').accessToken()
  if (!token) throw new Error('Connect ChatGPT to continue')
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST', signal, redirect: 'manual',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      model: 'gpt-6.3-astra', stream: true, store: false,
      instructions: 'You are a Relay assistant. Use create_pack_list when asked to create a packing list.',
      input: [
        { role: 'user', content: JSON.stringify({ bot: input.bot, context: input.context }) },
        { role: 'user', content: input.prompt },
      ],
      tools: [{ type: 'function', name: 'create_pack_list', description: 'Create a packing list in Relay.',
        strict: true, parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] } }],
    }),
  })
  if (!response.ok) throw new Error(`ChatGPT request failed (${response.status})`)
  let text = false
  for await (const event of events(response)) {
    signal.throwIfAborted()
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta) {
      text = true
      yield { type: 'delta', text: event.delta }
    } else if (event.type === 'response.completed') {
      // Do not dispatch a partial call if the stream fails or is cancelled.
      let pack = false
      for (const item of event.response.output) {
        if (item.type !== 'function_call') continue
        if (item.name !== 'create_pack_list' || !/^\s*\{\s*\}\s*$/.test(item.arguments)) throw new Error('Invalid ChatGPT tool call')
        pack = true
      }
      if (pack) {
        yield { type: 'pack.create' }
        if (!text) yield { type: 'delta', text: 'Your packing list is ready.' }
      } else if (!text) throw new Error('Empty ChatGPT reply')
      return
    } else if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) break
  }
  throw new Error('Incomplete ChatGPT reply')
}

export async function readExecutor(env: ProviderEnv): Promise<string> {
  if (env.RELAY_FIXTURES === '1') return 'Things: 2 pending Big Sur tasks.'
  if (!env.EXECUTOR_TOKEN) throw new Error('Connect Executor to continue')
  const version = '2026-07-28'
  const response = await fetch('https://mcp.executor.sh/mcp', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: {
      authorization: `Bearer ${env.EXECUTOR_TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version, 'MCP-Method': 'tools/call', 'MCP-Name': 'call',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} },
      name: 'call', arguments: { calls: { path: 'tools["things-cloud"].things_find_tasks', input: { contains_text: 'Big Sur', status: 'pending' } } },
    } }),
  })
  if (!response.ok) throw new Error(`Executor read failed (${response.status})`)
  let rpc
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    for await (const message of events(response)) {
      if (message.id === 1) { rpc = message; break }
    }
  } else rpc = await response.json()
  const result = rpc?.result
  const data = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? 'null')
  const execution = data?.execution
  const call = execution?.value
  const tasks = call?.value
  if (rpc?.id !== 1 || result?.isError || data?.status !== 'completed' || !execution?.ok || execution.truncated || !call?.ok || !Array.isArray(tasks)) {
    throw new Error('Executor read failed')
  }
  return `Things: ${tasks.length} pending Big Sur task${tasks.length === 1 ? '' : 's'}.`
}
